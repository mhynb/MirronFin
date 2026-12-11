import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import Chart from "../components/Chart";
import { IconTrash } from "../components/Icons";
import {
  computeHolding,
  portfolioFlows,
  xirr,
  type Holding,
} from "../lib/analytics";
import {
  deleteInvestmentTxn,
  latestNav,
  listAssets,
  listInvestmentTxns,
  listNavSnapshots,
  listPendingBuys,
  updateAssetCategory,
} from "../lib/db";
import { fmtMoney, fmtPct, todayStr } from "../lib/format";
import { syncAllMarketData } from "../lib/market";
import {
  ASSET_CATEGORY_COLOR,
  ASSET_CATEGORY_LABEL,
  type AssetCategory,
  type NavPoint,
} from "../lib/types";

interface HoldingVM {
  holding: Holding;
  price: number | null;
  mv: number | null;
  pnl: number | null;
  navDate: string | null;
  pnlPct: number | null;
  xirr: number | null;
}

/**
 * 持仓列表的排序维度（2026-10-17 新增）。
 * 收益金额和收益率是两个不同的问题——小仓位涨 50% 可能只赚 200，
 * 大仓位涨 5% 可能赚 2000，所以两个都要给。
 * XIRR 是资金加权年化，把每笔钱的时间成本算进去，对定投才是「真实收益」。
 */
type SortKey = "mv" | "pnl" | "pnlPct" | "xirr";

const SORT_OPTIONS: {
  key: SortKey;
  label: string;
  hint: string;
}[] = [
  { key: "mv", label: "市值", hint: "按当前市值排序（仓位大小）" },
  { key: "pnl", label: "收益金额", hint: "按实际盈亏金额排序——回答「哪只真赚到钱了」" },
  {
    key: "pnlPct",
    label: "收益率",
    hint: "按浮动盈亏占成本的比例排序。注意：这个口径忽略资金投入的时间，定投会被低估",
  },
  {
    key: "xirr",
    label: "XIRR 年化",
    hint: "资金加权年化，算进每笔钱的时间成本——定投场景下最真实的收益口径",
  },
];

/** 取排序用的数值；null（算不出来）一律排最后 */
function sortValue(v: HoldingVM, key: SortKey): number | null {
  switch (key) {
    case "mv":
      return v.mv;
    case "pnl":
      return v.pnl;
    case "pnlPct":
      return v.pnlPct;
    case "xirr":
      return v.xirr;
  }
}

const TYPE_LABEL = { buy: "申购", sell: "赎回", dividend: "红利再投" } as const;
const TYPE_BADGE = { buy: "badge-buy", sell: "badge-sell", dividend: "badge-div" } as const;

export default function HoldingsPage() {
  const [vms, setVms] = useState<HoldingVM[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  /** 待确认申购（只记了金额，份额等净值公布后由 App 启动时自动补） */
  const [pending, setPending] = useState<
    { name: string; amount: number; date: string }[]
  >([]);
  /** 排序维度（默认市值，与改动前一致）+ 升降序 */
  const [sortKey, setSortKey] = useState<SortKey>("mv");
  const [sortDesc, setSortDesc] = useState(true);
  const [navs, setNavs] = useState<NavPoint[]>([]);
  const detailRef = useRef<HTMLDivElement>(null);

  /** 资产列表项（在持仓与已清仓共用一套渲染） */
  const renderItem = (v: HoldingVM) => {
    const a = v.holding.asset;
    const active = selected === a.id;
    return (
      <div
        key={a.id}
        className={`asset-item ${active ? "active" : ""}`}
        onClick={() => setSelected(a.id)}
      >
        <div style={{ fontWeight: 600 }}>{a.name}</div>
        <div
          style={{
            fontSize: 12,
            color: "var(--text-secondary)",
            marginTop: 2,
          }}
        >
          {a.type === "fund" ? "基金" : "股票"} · {a.code} ·{" "}
          <span style={{ color: ASSET_CATEGORY_COLOR[a.category] }}>
            {ASSET_CATEGORY_LABEL[a.category]}
          </span>
          {v.holding.shares === 0 && " · 已清仓"}
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            marginTop: 6,
            fontSize: 13,
          }}
        >
          <span className="num">
            {v.mv == null ? "无法估值" : `¥${fmtMoney(v.mv)}`}
          </span>
          {v.holding.shares === 0 ? (
            <span
              className={`num ${
                v.holding.realized > 0
                  ? "text-rise"
                  : v.holding.realized < 0
                  ? "text-fall"
                  : ""
              }`}
            >
              {v.holding.realized >= 0 ? "+¥" : "-¥"}
              {fmtMoney(Math.abs(v.holding.realized))} 已实现
            </span>
          ) : (
            /* 右侧数字跟着排序维度走——按什么排就显示什么，
               否则按「收益金额」排完卡片上却是收益率，等于排序依据没露出来 */
            (() => {
              if (sortKey === "pnl") {
                if (v.pnl == null) return <span className="num">—</span>;
                return (
                  <span
                    className={`num ${
                      v.pnl > 0 ? "text-rise" : v.pnl < 0 ? "text-fall" : ""
                    }`}
                  >
                    {v.pnl >= 0 ? "+¥" : "-¥"}
                    {fmtMoney(Math.abs(v.pnl))}
                  </span>
                );
              }
              if (sortKey === "xirr") {
                return (
                  <span
                    className={`num ${
                      (v.xirr ?? 0) > 0
                        ? "text-rise"
                        : (v.xirr ?? 0) < 0
                        ? "text-fall"
                        : ""
                    }`}
                  >
                    {fmtPct(v.xirr)}
                  </span>
                );
              }
              if (v.pnl == null) return <span className="num">—</span>;
              return (
                <span
                  className={`num ${
                    v.pnl > 0 ? "text-rise" : v.pnl < 0 ? "text-fall" : ""
                  }`}
                >
                  {v.pnl >= 0 ? "+" : ""}
                  {fmtPct(v.pnlPct)}
                </span>
              );
            })()
          )}
        </div>
      </div>
    );
  };
  const [syncMsg, setSyncMsg] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const load = useCallback(async () => {
    const [assets, trades] = await Promise.all([
      listAssets(),
      listInvestmentTxns(),
    ]);
    const out: HoldingVM[] = [];
    for (const a of assets) {
      const ts = trades.filter((t) => t.asset_id === a.id);
      if (ts.length === 0) continue;
      const h = computeHolding(a, ts);
      const nav = await latestNav(a.id);
      const price = nav?.nav ?? null;
      const mv = price == null ? (h.shares === 0 ? 0 : null) : h.shares * price;
      const pnl = mv == null ? null : mv - h.cost;
      out.push({
        holding: h,
        price,
        mv,
        pnl,
        navDate: nav?.date ?? null,
        pnlPct: pnl != null && h.cost > 0 ? pnl / h.cost : null,
        xirr: mv == null ? null : xirr(portfolioFlows(ts, todayStr(), mv)),
      });
    }
    out.sort((x, y) => (y.mv ?? -1) - (x.mv ?? -1));
    setVms(out);
    setSelected((s) => (s ?? out[0]?.holding.asset.id ?? null));

    // 待确认申购：只记了金额、份额还没公布。单独列出来，别让它悄悄消失
    const pends = await listPendingBuys();
    setPending(
      pends.map((t) => ({
        name: assets.find((a) => a.id === t.asset_id)?.name ?? "未知标的",
        amount: t.amount,
        date: t.date,
      }))
    );
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const sel = vms.find((v) => v.holding.asset.id === selected) ?? null;

  // 在持仓 / 已清仓分组：清仓的退出主列表，收进默认折叠的「已清仓」区。
  // 交易数据一条不删——已实现收益 / XIRR / 复盘都靠它。
  //
  // 排序只作用于「在持仓」：清仓标的的成本已归零，收益率和 XIRR 口径都变了，
  // 混在一起排没有可比性；历史区保持按最后交易日倒序（用户选的）。
  const openVms = useMemo(() => {
    const list = vms.filter((v) => v.holding.shares > 0);
    const dir = sortDesc ? -1 : 1;
    return [...list].sort((x, y) => {
      const a = sortValue(x, sortKey);
      const b = sortValue(y, sortKey);
      // null（该口径算不出来，如 XIRR 无解）永远沉到最后，不参与升降序翻转
      if (a === null && b === null) return 0;
      if (a === null) return 1;
      if (b === null) return -1;
      return (a - b) * dir;
    });
  }, [vms, sortKey, sortDesc]);
  const closedVms = vms
    // shares=0 有两种：真清仓了 / 只有一笔待确认申购（份额还没公布）。
    // 后者不是"清仓"，别把它塞进已清仓区误导用户。
    .filter(
      (v) =>
        v.holding.shares === 0 && !v.holding.trades.some((t) => t.pending)
    )
    .sort((a, b) => {
      const la = a.holding.trades[a.holding.trades.length - 1]?.date ?? "";
      const lb = b.holding.trades[b.holding.trades.length - 1]?.date ?? "";
      return lb.localeCompare(la); // 最近清仓的在最前
    });

  // 市值 hero 大数字：整数/小数拆开，小数降级（与首页 hero 同一语言）
  const [mvInt, mvDec] =
    sel?.mv != null ? fmtMoney(sel.mv).split(".") : ["0", "00"];

  // 按投资风格分组统计（只算在持仓的，清仓不算）
  const catStats = useMemo(() => {
    const map = new Map<AssetCategory, number>();
    for (const v of vms) {
      if (v.holding.shares === 0 || v.mv == null) continue;
      const c = v.holding.asset.category;
      map.set(c, (map.get(c) ?? 0) + v.mv);
    }
    const total = [...map.values()].reduce((s, x) => s + x, 0);
    return [...map.entries()]
      .map(([cat, mv]) => ({
        cat,
        mv,
        pct: total > 0 ? mv / total : 0,
      }))
      .sort((a, b) => b.mv - a.mv);
  }, [vms]);

  async function onChangeCategory(id: number, category: AssetCategory) {
    await updateAssetCategory(id, category);
    await load();
  }

  useEffect(() => {
    if (selected !== null) listNavSnapshots(selected).then(setNavs);
  }, [selected, vms]);

  // 切换标的时右栏回到顶部——详情 hero（当前市值）必须第一时间可见
  useEffect(() => {
    detailRef.current?.scrollTo({ top: 0 });
  }, [selected]);

  async function onSync() {
    setSyncing(true);
    setSyncMsg("同步中…");
    setSyncProgress({ done: 0, total: 0 });
    // 手动同步 = force：绕过所有节流规则（用户点了就必须立刻有反馈）
    const r = await syncAllMarketData(
      { force: true },
      (done, total) => {
        setSyncProgress({ done, total });
      }
    );
    setSyncMsg(r.message);
    setSyncing(false);
    setSyncProgress(null);
    await load();
  }

  async function onDeleteTrade(id: number) {
    if (!window.confirm("删除这笔交易记录？持仓和现金会随之重新计算。")) return;
    await deleteInvestmentTxn(id);
    await load();
  }

  if (vms.length === 0) {
    return (
      <div className="page">
        <div className="page-header">
          <div>
            <div className="page-title">持仓</div>
            <div className="page-sub">基金 / 股票资产</div>
          </div>
        </div>
        <div className="empty">
          <div className="empty-title">还没有投资记录</div>
          <div className="empty-sub">
            去<Link to="/entry">录入</Link>第一笔申购，这里就会长出持仓
          </div>
        </div>
      </div>
    );
  }

  const navChartOption = {
    tooltip: { trigger: "axis" },
    grid: { left: 8, right: 8, top: 16, bottom: 24, containLabel: true },
    xAxis: { type: "category", data: navs.map((p) => p.date) },
    yAxis: { type: "value", scale: true },
    series: [
      {
        type: "line",
        data: navs.map((p) => p.nav),
        showSymbol: false,
        lineStyle: { width: 2, color: "#007AFF" },
        itemStyle: { color: "#007AFF" },
        areaStyle: { color: "rgba(0,122,255,0.08)" },
      },
    ],
  };

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-title">持仓</div>
          <div className="page-sub">基金 / 股票资产</div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {syncMsg && (
            <span style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
              {syncMsg}
            </span>
          )}
          <button className="btn btn-ghost" onClick={onSync} disabled={syncing}>
            {syncing
              ? syncProgress && syncProgress.total > 0
                ? `同步中 ${syncProgress.done}/${syncProgress.total}`
                : "同步中…"
              : "同步行情"}
          </button>
        </div>
      </div>

      <div className="card section-gap">
        <div className="card-title">投资结构</div>
        {catStats.length === 0 ? (
          <div className="empty-sub">暂无在持仓的标的</div>
        ) : (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 20 }}>
            {catStats.map((s) => (
              <div key={s.cat} style={{ minWidth: 96 }}>
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--text-secondary)",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: "50%",
                      background: ASSET_CATEGORY_COLOR[s.cat],
                      flexShrink: 0,
                    }}
                  />
                  {ASSET_CATEGORY_LABEL[s.cat]}
                </div>
                <div className="num" style={{ fontSize: 16, fontWeight: 600, marginTop: 2 }}>
                  ¥{fmtMoney(s.mv)}
                </div>
                <div className="num" style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
                  {fmtPct(s.pct)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mv-layout">
        <div className="card mv-list" style={{ padding: 8 }}>
          {/* 在途申购：钱已经出账、份额还没公布。不做成可操作项——
              净值出来 App 启动时会自动补，这里只负责让用户知道钱去哪了 */}
          {pending.length > 0 && (
            <div className="hold-pending">
              <span>
                在途申购 {pending.length} 笔 · ¥
                {fmtMoney(pending.reduce((s, p) => s + p.amount, 0))}
                <span className="hold-pending-names">
                  （{pending.map((p) => `${p.name} ${p.date.slice(5)}`).join("、")}）
                </span>
              </span>
              <span className="hold-pending-note">净值公布后自动补份额</span>
            </div>
          )}
          {/* 排序栏：点已选中的维度可翻转升降序（想看「亏得最多」就让它倒过来） */}
          <div className="hold-sort">
            <span className="hold-sort-label">排序</span>
            {SORT_OPTIONS.map((o) => {
              const on = sortKey === o.key;
              return (
                <button
                  key={o.key}
                  className={"hold-sort-chip" + (on ? " active" : "")}
                  title={o.hint + (on ? "（再点一次切换升/降序）" : "")}
                  onClick={() => {
                    if (on) setSortDesc((d) => !d);
                    else {
                      setSortKey(o.key);
                      setSortDesc(true);
                    }
                  }}
                >
                  {o.label}
                  {on && (
                    <span className="hold-sort-arrow">
                      {sortDesc ? "↓" : "↑"}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {openVms.map(renderItem)}

          {closedVms.length > 0 && (
            <>
              <button
                className="closed-toggle"
                onClick={() => setShowClosed((s) => !s)}
              >
                <span>
                  已清仓 · {closedVms.length} 个
                </span>
                <span>{showClosed ? "收起 ↑" : "展开 ↓"}</span>
              </button>
              {showClosed && closedVms.map(renderItem)}
            </>
          )}
        </div>

        {sel && (
          <div
            className="mv-detail"
            ref={detailRef}
            style={{ display: "flex", flexDirection: "column", gap: 16 }}
          >
            <div className="card">
              <div className="card-title">
                {sel.holding.asset.name}（{sel.holding.asset.code}）
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  margin: "-8px 0 12px",
                }}
              >
                <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                  投资类型
                </span>
                <select
                  className="select"
                  style={{ width: 130, height: 30, fontSize: 13 }}
                  value={sel.holding.asset.category}
                  onChange={(e) =>
                    onChangeCategory(
                      sel.holding.asset.id,
                      e.target.value as AssetCategory
                    )
                  }
                >
                  {(Object.keys(ASSET_CATEGORY_LABEL) as AssetCategory[]).map(
                    (c) => (
                      <option key={c} value={c}>
                        {ASSET_CATEGORY_LABEL[c]}
                      </option>
                    )
                  )}
                </select>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    background:
                      ASSET_CATEGORY_COLOR[sel.holding.asset.category],
                  }}
                />
              </div>
              <div className="asset-hero">
                <div>
                  <div className="stat-label">当前市值</div>
                  <div className="stat-hero num">
                    {sel.mv == null ? (
                      "无法估值"
                    ) : (
                      <>
                        ¥{mvInt}
                        <span className="hero-dec">.{mvDec}</span>
                      </>
                    )}
                  </div>
                </div>
                <div>
                  <div className="stat-label">持有收益</div>
                  <div
                    className={`asset-hero-pnl-value num ${
                      (sel.pnl ?? 0) > 0
                        ? "text-rise"
                        : (sel.pnl ?? 0) < 0
                        ? "text-fall"
                        : ""
                    }`}
                  >
                    {sel.pnl == null ? (
                      "—"
                    ) : (
                      <>
                        {sel.pnl >= 0 ? "+" : ""}¥{fmtMoney(sel.pnl)}（
                        {fmtPct(sel.pnlPct)}）
                      </>
                    )}
                  </div>
                </div>
              </div>
              <div className="stat-row">
                <div>
                  <div className="stat-label">持有份额</div>
                  <div className="stat-mid num">
                    {sel.holding.shares.toLocaleString("zh-CN", {
                      maximumFractionDigits: 2,
                    })}
                  </div>
                </div>
                <div>
                  <div className="stat-label">持有成本</div>
                  <div className="stat-mid num">¥{fmtMoney(sel.holding.cost)}</div>
                </div>
                <div>
                  <div className="stat-label">
                    最新价{sel.navDate ? ` · ${sel.navDate}` : ""}
                  </div>
                  <div className="stat-mid num">
                    {sel.price == null ? "无法估值" : sel.price}
                  </div>
                </div>
                <div>
                  <div className="stat-label">XIRR 年化</div>
                  <div
                    className={`stat-mid num ${
                      (sel.xirr ?? 0) > 0
                        ? "text-rise"
                        : (sel.xirr ?? 0) < 0
                        ? "text-fall"
                        : ""
                    }`}
                  >
                    {fmtPct(sel.xirr)}
                  </div>
                </div>
                <div>
                  <div className="stat-label">已实现收益</div>
                  <div
                    className={`stat-mid num ${
                      sel.holding.realized > 0
                        ? "text-rise"
                        : sel.holding.realized < 0
                        ? "text-fall"
                        : ""
                    }`}
                  >
                    {sel.holding.realized >= 0 ? "+" : ""}¥
                    {fmtMoney(sel.holding.realized)}
                  </div>
                </div>
              </div>
            </div>

            <div className="card">
              <div className="card-title">净值走势</div>
              {navs.length > 1 ? (
                <Chart option={navChartOption} height={220} />
              ) : (
                <div className="empty">
                  <div className="empty-sub">
                    暂无净值数据，点右上角「同步行情」拉取
                  </div>
                </div>
              )}
            </div>

            <div className="card">
              <div className="card-title">
                交易记录 · {sel.holding.trades.length} 笔
              </div>
              <table className="table">
                <thead>
                  <tr>
                    <th>日期</th>
                    <th>类型</th>
                    <th style={{ textAlign: "right" }}>份额</th>
                    <th style={{ textAlign: "right" }}>单价</th>
                    <th style={{ textAlign: "right" }}>金额</th>
                    <th>账户</th>
                    <th style={{ width: 36 }}></th>
                  </tr>
                </thead>
                <tbody>
                  {[...sel.holding.trades].reverse().map((t) => (
                    <tr key={t.id}>
                      <td>{t.date}</td>
                      <td>
                        <span className={`badge ${TYPE_BADGE[t.type]}`}>
                          {TYPE_LABEL[t.type]}
                        </span>
                      </td>
                      <td style={{ textAlign: "right" }}>{t.shares}</td>
                      <td style={{ textAlign: "right" }}>{t.price}</td>
                      <td style={{ textAlign: "right" }}>
                        ¥{fmtMoney(t.amount)}
                      </td>
                      <td>{t.account_name ?? "—"}</td>
                      <td>
                        <button
                          className="txn-del"
                          style={{ opacity: 1 }}
                          title="删除"
                          onClick={() => onDeleteTrade(t.id)}
                        >
                          <IconTrash size={14} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
