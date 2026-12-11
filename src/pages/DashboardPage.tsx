import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import Chart from "../components/Chart";
import ReconcileModal from "../components/ReconcileModal";
import { IconChevronRight, IconPlus } from "../components/Icons";
import {
  aggregatePnl,
  allocationTrend,
  buildAssetValueSeries,
  dailyPnlSeries,
  flowAdjustedCumReturn,
  lastMonthEnds,
  latestSettledDate,
  mergeSeries,
  monthRealized,
  navCoverageByDate,
  type PnlGranularity,
  type ValuePoint,
} from "../lib/analytics";
import { buildPortfolioValuation } from "../lib/financeSemantics";
import {
  addInvestmentTxn,
  getMeta,
  getOrCreateAsset,
  listAccounts,
  listAssets,
  listInvestmentTxns,
  listNavSnapshots,
  listTransactions,
  monthSummary,
  recentTransactions,
  setMeta,
  setOpeningBalance,
} from "../lib/db";
import { currentMonth, fmtMoney, monthLabel, shortDate, todayStr } from "../lib/format";
import {
  fetchFundInfo,
  fetchStockInfo,
  syncAllMarketData,
  toTencentCode,
} from "../lib/market";
import {
  ASSET_CATEGORY_COLOR,
  ASSET_CATEGORY_LABEL,
  type Account,
  type AssetCategory,
  type InvestmentTxn,
  type MonthSummary,
  type NavPoint,
  type Transaction,
} from "../lib/types";

/** 期初持仓编辑行（投资类初始资产） */
interface HoldingDraft {
  key: number;
  type: "fund" | "stock";
  code: string;
  name: string;
  shares: string;
  price: string;
}

/** 启动同步只做一次（模块级，切页回来不重复全量拉） */
let startupSynced = false;

const PNL_TABS: { key: PnlGranularity; label: string }[] = [
  { key: "day", label: "日" },
  { key: "week", label: "周" },
  { key: "month", label: "月" },
  { key: "year", label: "年" },
];

// 日档不叫「今日」也不叫「昨日」：QDII 净值 T+1/T+2，周一、节假日「昨日」根本没有净值日。
const PNL_LABEL: Record<PnlGranularity, string> = {
  day: "最近结算收益",
  week: "本周收益",
  month: "本月收益",
  year: "今年收益",
};

interface InvestState {
  fundMV: number;
  stockMV: number;
  /** 已下单但份额待确认的申购金额（钱已经从银行卡出去，只是还没变成份额） */
  pendingTotal: number;
  unvaluedCount: number;
  catMV: Partial<Record<AssetCategory, number>>;
  curve: [string, number][];
  /** 首页收益行：主数字只取已结算日，未结算的当天不进来晃 */
  pnlDaily: ValuePoint[];
  pnlTrades: InvestmentTxn[];
  settledAsOf: string;
  settledRatio: number;
  latestAsOf: string;
  latestRatio: number;
}

export default function DashboardPage() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [granularity, setGranularity] = useState<PnlGranularity>("day");
  const [inv, setInv] = useState<InvestState>({
    fundMV: 0,
    stockMV: 0,
    pendingTotal: 0,
    unvaluedCount: 0,
    catMV: {},
    curve: [],
    pnlDaily: [],
    pnlTrades: [],
    settledAsOf: "",
    settledRatio: 0,
    latestAsOf: "",
    latestRatio: 0,
  });
  const [summary, setSummary] = useState<MonthSummary>({
    income: 0,
    expense: 0,
  });
  const [invRealized, setInvRealized] = useState(0);
  const [recent, setRecent] = useState<Transaction[]>([]);
  const [nwSeries, setNwSeries] = useState<number[]>([]);
  const [showBackup, setShowBackup] = useState(false);
  const [backupMsg, setBackupMsg] = useState("");
  const [showOpening, setShowOpening] = useState(false);
  const [showReconcile, setShowReconcile] = useState(false);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [savingOpening, setSavingOpening] = useState(false);
  const [holdings, setHoldings] = useState<HoldingDraft[]>([]);
  const [holdingDate, setHoldingDate] = useState(todayStr());
  const holdingKey = useRef(0);
  const month = currentMonth();

  const loadInvestments = useCallback(async () => {
    const [assetsAll, tradesAll, txnsAll, accs] = await Promise.all([
      listAssets(),
      listInvestmentTxns(),
      listTransactions({}),
      listAccounts(),
    ]);
    const used = assetsAll.filter((a) =>
      tradesAll.some((t) => t.asset_id === a.id)
    );
    let fundMV = 0;
    let stockMV = 0;
    const catMV: Partial<Record<AssetCategory, number>> = {};
    const perAsset: ValuePoint[][] = [];
    const navsByAsset = new Map<number, NavPoint[]>();
    for (const a of used) {
      const ts = tradesAll.filter((t) => t.asset_id === a.id);
      const navs = await listNavSnapshots(a.id);
      navsByAsset.set(a.id, navs);
      perAsset.push(buildAssetValueSeries(ts, navs));
    }
    const valuation = buildPortfolioValuation(
      used,
      tradesAll,
      navsByAsset,
      todayStr()
    );
    for (const h of valuation.holdings) {
      const mv = h.marketValue ?? 0;
      if (h.asset.type === "fund") fundMV += mv;
      else stockMV += mv;
      catMV[h.asset.category] = (catMV[h.asset.category] ?? 0) + mv;
    }
    const merged = mergeSeries(perAsset);
    const curveFull = flowAdjustedCumReturn(merged, tradesAll);
    // 主数字只认「已结算」的净值日：覆盖 ≥99% 持仓市值的那一天。
    // 只数会骗人 —— 16 只 QDII 没更新可能只占 18% 的钱，所以按市值判定。
    const navDates = [...navsByAsset.values()].flatMap((ns) =>
      ns.map((n) => n.date)
    );
    const allDates = [...new Set(navDates)].sort();
    const coverage = navCoverageByDate(
      used,
      tradesAll,
      navsByAsset,
      allDates.slice(-14)
    );
    const latestAsOf = allDates[allDates.length - 1] ?? "";
    const settledAsOf = latestSettledDate(coverage) ?? latestAsOf;
    const settledRatio =
      coverage.find((c) => c.date === settledAsOf)?.ratio ?? 0;
    const latestRatio =
      coverage.find((c) => c.date === latestAsOf)?.ratio ?? 0;
    const pnlDaily = settledAsOf
      ? dailyPnlSeries(merged, tradesAll).filter((p) => p.date <= settledAsOf)
      : [];
    setInv({
      fundMV,
      stockMV,
      pendingTotal: valuation.pendingValue,
      unvaluedCount: valuation.unvalued.length,
      catMV,
      curve: curveFull.map(
        (p) => [p.date, +(p.value * 100).toFixed(2)] as [string, number]
      ),
      pnlDaily,
      pnlTrades: tradesAll,
      settledAsOf,
      settledRatio,
      latestAsOf,
      latestRatio,
    });
    setInvRealized(monthRealized(tradesAll, month));
    // 净资产月度序列：喂 hero 迷你走势曲线 + 「较上月」环比
    const alloc = allocationTrend(
      lastMonthEnds(12),
      txnsAll,
      tradesAll,
      used,
      navsByAsset,
      accs
    );
    setNwSeries(
      alloc.map((p) => p.cash + p.fund + p.stock + p.housing + p.pending)
    );
  }, []);

  useEffect(() => {
    (async () => {
      const accs = await listAccounts();
      setAccounts(accs);
      setSummary(await monthSummary(month));
      setRecent(await recentTransactions(8));
      await loadInvestments();
    })();
  }, [month, loadInvestments]);

  const cash = accounts
    .filter((a) => a.type !== "housing_fund")
    .reduce((s, a) => s + a.balance, 0);
  const housingBalance = accounts
    .filter((a) => a.type === "housing_fund")
    .reduce((s, a) => s + a.balance, 0);
  // 首次使用引导：期初全为 0 且没有任何流水时，提示先设置当前资产
  const needInitGuide =
    accounts.length > 0 &&
    accounts.every((a) => a.opening_balance === 0) &&
    recent.length === 0;

  function openOpeningModal() {
    const d: Record<number, string> = {};
    for (const a of accounts) {
      d[a.id] = a.opening_balance === 0 ? "" : String(a.opening_balance);
    }
    setDrafts(d);
    setHoldings([]);
    setHoldingDate(todayStr());
    setShowOpening(true);
  }

  function updateHolding(key: number, patch: Partial<HoldingDraft>) {
    setHoldings((hs) =>
      hs.map((h) => (h.key === key ? { ...h, ...patch } : h))
    );
  }

  /** 代码失焦后自动带出名称和最新净值/现价（成本价可再手动改） */
  async function lookupHolding(h: HoldingDraft) {
    const code = h.code.trim();
    if (!code) return;
    try {
      if (h.type === "fund") {
        const info = await fetchFundInfo(code);
        if (info) {
          updateHolding(h.key, {
            name: info.name,
            price: h.price || (Number.isFinite(info.nav) ? String(info.nav) : ""),
          });
        } else {
          alert(`未识别基金代码 ${code}，可检查代码后重试，或手动填写名称和成本价`);
        }
      } else {
        const info = await fetchStockInfo(toTencentCode(code));
        if (info) {
          updateHolding(h.key, {
            name: info.name,
            price: h.price || (Number.isFinite(info.price) ? String(info.price) : ""),
          });
        } else {
          alert(`未识别股票代码 ${code}，可检查代码后重试，或手动填写名称和成本价`);
        }
      }
    } catch (e) {
      alert(`查询 ${code} 失败：${String(e)}。可手动填写名称和成本价`);
    }
  }

  async function saveOpening() {
    setSavingOpening(true);
    try {
      // 1) 现金类账户期初
      for (const a of accounts) {
        const raw = (drafts[a.id] ?? "").trim();
        const v = raw === "" ? 0 : Number(raw);
        if (!Number.isFinite(v) || v < 0) {
          throw new Error(`「${a.name}」的金额无效`);
        }
        if (v !== a.opening_balance) await setOpeningBalance(a.id, v);
      }
      // 2) 投资持仓期初：记为 account_id=null 的申购（不扣现金）
      for (const h of holdings) {
        const code = h.code.trim();
        if (!code) continue; // 空行跳过
        const shares = Number(h.shares);
        const price = Number(h.price);
        if (!Number.isFinite(shares) || shares <= 0) {
          throw new Error(`持仓 ${code} 的份额无效`);
        }
        if (!Number.isFinite(price) || price <= 0) {
          throw new Error(`持仓 ${code} 的成本单价无效`);
        }
        const name = h.name.trim() || code;
        const assetId = await getOrCreateAsset(code, name, h.type);
        await addInvestmentTxn({
          asset_id: assetId,
          date: holdingDate,
          type: "buy",
          amount: Math.round(shares * price * 100) / 100,
          shares,
          price,
          account_id: null,
        });
      }
      setShowOpening(false);
      setAccounts(await listAccounts());
      await loadInvestments();
    } catch (e) {
      alert(String(e instanceof Error ? e.message : e));
    } finally {
      setSavingOpening(false);
    }
  }

  // 打开软件就拉一次最新数据（force 绕过节流），不用手动去同步。
  // 进程内只做一次，避免每次切回首页重复全量请求。
  useEffect(() => {
    if (startupSynced) return;
    startupSynced = true;
    (async () => {
      const r = await syncAllMarketData({ force: true });
      if (r.ok && r.message === "行情同步完成") await loadInvestments();
    })();
  }, [loadInvestments]);

  // 超 30 天没「导出到另一台设备」→ 轻提醒（2026-10-19 从 7 天放宽）。
  // 本机快照已改为每天自动做（backups/ 目录，保留 30 份），防的是写坏/误删这类小事故；
  // 这里提醒的是低频但致命的「整盘故障」——必须存到 U 盘/网盘/另一台机器才算数。
  useEffect(() => {
    getMeta("last_backup_at").then((v) => {
      if (!v) {
        setShowBackup(true);
        return;
      }
      const days = (Date.now() - new Date(v).getTime()) / 86400000;
      if (days > 30) setShowBackup(true);
    });
  }, []);

  async function doBackup() {
    try {
      const dir = await open({ directory: true, title: "选择备份目录" });
      if (!dir) return;
      const dest = `${dir}/mirrorfin-backup-${todayStr()}.db`;
      await invoke<string>("export_backup", { destPath: dest });
      await setMeta("last_backup_at", new Date().toISOString());
      setShowBackup(false);
      setBackupMsg(`已备份到 ${dest}`);
    } catch (e) {
      setBackupMsg(`备份失败：${String(e)}`);
    }
  }

  const netWorth =
    cash + inv.fundMV + inv.stockMV + housingBalance + inv.pendingTotal;
  const balance = summary.income - summary.expense;

  // hero 大数字：整数/小数拆开，小数降级
  const [nwInt, nwDec] = fmtMoney(netWorth).split(".");
  // 较上月环比：上月末净资产为 0（刚开始记账）时不显示，避免 "+全部身家" 的怪话
  const prevNW = nwSeries.length >= 2 ? nwSeries[nwSeries.length - 2] : null;
  const nwDelta = prevNW !== null && prevNW > 0 ? netWorth - prevNW : null;
  // 迷你走势曲线（220×56，全部为零时不画）
  const spark = (() => {
    if (nwSeries.length < 2) return null;
    const W = 220;
    const H = 56;
    const PAD = 4;
    const min = Math.min(...nwSeries);
    const max = Math.max(...nwSeries);
    if (max <= 0) return null;
    const span = max - min || 1;
    const step = (W - PAD * 2) / (nwSeries.length - 1);
    const pts = nwSeries.map(
      (v, i) =>
        [
          +(PAD + i * step).toFixed(1),
          +(H - PAD - ((v - min) / span) * (H - PAD * 2)).toFixed(1),
        ] as [number, number]
    );
    return {
      points: pts.map((p) => p.join(",")).join(" "),
      end: pts[pts.length - 1],
    };
  })();

  // 首页收益行：日 / 周 / 月 / 年切换，共用同一条每日盈亏序列
  const pnlBuckets = useMemo(
    () => aggregatePnl(inv.pnlDaily, inv.pnlTrades, granularity),
    [inv.pnlDaily, inv.pnlTrades, granularity]
  );
  const pnlCurrent =
    pnlBuckets.length > 0 ? pnlBuckets[pnlBuckets.length - 1] : null;
  const pnlBars = (() => {
    const items = pnlBuckets.slice(-16);
    if (items.length === 0) return null;
    const W = 200;
    const H = 44;
    const mid = H / 2;
    const max = Math.max(1, ...items.map((b) => Math.abs(b.value)));
    const step = W / items.length;
    const bw = Math.min(8, step * 0.6);
    return items.map((b, i) => {
      const h = Math.max(1.5, (Math.abs(b.value) / max) * (mid - 2));
      return {
        key: b.key,
        x: +(i * step + (step - bw) / 2).toFixed(1),
        y: +(b.value >= 0 ? mid - h : mid).toFixed(1),
        w: +bw.toFixed(1),
        h: +h.toFixed(1),
        rise: b.value >= 0,
      };
    });
  })();
  const pnlSub = (() => {
    if (!pnlCurrent) return "";
    if (granularity === "day") {
      const pending =
        inv.latestAsOf > inv.settledAsOf
          ? ` · ${inv.latestAsOf.slice(5)} 待结算（${(inv.latestRatio * 100).toFixed(0)}%）`
          : "";
      return `${inv.settledAsOf} 已结算 · 覆盖 ${(inv.settledRatio * 100).toFixed(1)}% 持仓市值${pending}`;
    }
    const flow =
      pnlCurrent.flow < 0
        ? `净收回 ¥${fmtMoney(Math.abs(pnlCurrent.flow))}`
        : `本期投入 ¥${fmtMoney(pnlCurrent.flow)}`;
    return `${pnlCurrent.from} ~ ${pnlCurrent.to} · ${flow}`;
  })();

  const allocOption = {
    tooltip: {
      trigger: "item",
      valueFormatter: (v: unknown) => "¥" + fmtMoney(Number(v)),
    },
    legend: { bottom: 0 },
    series: [
      {
        type: "pie",
        radius: ["46%", "70%"],
        center: ["50%", "44%"],
        itemStyle: { borderRadius: 6, borderColor: "#fff", borderWidth: 2 },
        label: { show: false },
        data: [
          { name: "现金", value: +cash.toFixed(2), itemStyle: { color: "#8E8E93" } },
          { name: "公积金", value: +housingBalance.toFixed(2), itemStyle: { color: "#34C759" } },
          ...(Object.keys(ASSET_CATEGORY_LABEL) as AssetCategory[]).map(
            (c) => ({
              name: ASSET_CATEGORY_LABEL[c],
              value: +(inv.catMV[c] ?? 0).toFixed(2),
              itemStyle: { color: ASSET_CATEGORY_COLOR[c] },
            })
          ),
        ].filter((d) => d.value > 0.005),
      },
    ],
  };

  const curveOption = {
    tooltip: {
      trigger: "axis",
      valueFormatter: (v: unknown) => `${Number(v).toFixed(2)}%`,
    },
    grid: { left: 8, right: 8, top: 16, bottom: 24, containLabel: true },
    xAxis: { type: "time" },
    yAxis: { type: "value", axisLabel: { formatter: "{value}%" }, scale: true },
    series: [
      {
        type: "line",
        data: inv.curve,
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
          <div className="page-title">首页</div>
          <div className="page-sub">{monthLabel(month)}</div>
        </div>
        <Link to="/entry" className="btn btn-primary">
          <IconPlus size={16} />
          记一笔
        </Link>
      </div>

      {needInitGuide && (
        <div className="banner">
          <span style={{ flex: 1 }}>
            欢迎使用 MirrorFin。开始前先设置一下当前的资产——微信/支付宝/
            银行卡里的余额，以及已持有的基金股票，之后记的每一笔都会在这个基础上增减。
          </span>
          <button className="btn btn-primary" onClick={openOpeningModal}>
            设置初始资产
          </button>
        </div>
      )}

      {showBackup && (
        <div className="banner">
          <span style={{ flex: 1 }}>
            数据只存在这台电脑上，超过 30 天没往别处导出过了。建议每一两个月导一份到
            U 盘或网盘——只有存到<strong>另一台设备</strong>上才防得了硬盘整盘故障
            （本机每天已自动存快照，但它救不了整块盘）。
          </span>
          <button className="btn btn-primary" onClick={doBackup}>
            立即备份
          </button>
          <button className="btn btn-ghost" onClick={() => setShowBackup(false)}>
            稍后
          </button>
        </div>
      )}
      {backupMsg && (
        <div className="toast toast-success" style={{ marginBottom: 16 }}>
          {backupMsg}
        </div>
      )}

      <div className="card hero-card section-gap">
        <div className="hero-label">
          净资产{inv.unvaluedCount > 0 ? "（已知小计）" : ""}
        </div>
        <div className="hero-top">
          <div className="hero-value num">
            ¥{nwInt}
            <span className="hero-dec">.{nwDec}</span>
          </div>
          {spark && (
            <svg
              className="hero-spark"
              width="220"
              height="56"
              viewBox="0 0 220 56"
            >
              <polyline
                points={spark.points}
                fill="none"
                stroke="var(--accent)"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle
                cx={spark.end[0]}
                cy={spark.end[1]}
                r="3"
                fill="var(--accent)"
              />
            </svg>
          )}
        </div>
        <div className="hero-sub">
          {nwDelta !== null && (
            <>
              较上月{" "}
              <span className={nwDelta >= 0 ? "text-rise" : "text-fall"}>
                {nwDelta >= 0 ? "+" : "-"}¥{fmtMoney(Math.abs(nwDelta))}
              </span>
              {" · "}
            </>
          )}
          现金 ¥{fmtMoney(cash)} · 基金 ¥{fmtMoney(inv.fundMV)} · 股票 ¥
          {fmtMoney(inv.stockMV)}
          {inv.pendingTotal > 0.005 && (
            <> · 在途 ¥{fmtMoney(inv.pendingTotal)}</>
          )}
          {housingBalance > 0.005 && (
            <> · 公积金 ¥{fmtMoney(housingBalance)}</>
          )}
          {inv.unvaluedCount > 0 && (
            <> · {inv.unvaluedCount} 个持仓缺少净值，未计入</>
          )}
        </div>
        {pnlCurrent && (
          <div className="hero-pnl">
            <div className="hero-pnl-head">
              <span className="hero-pnl-label">{PNL_LABEL[granularity]}</span>
              <div className="hero-pnl-tabs">
                {PNL_TABS.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    className={`hero-pnl-tab${
                      granularity === t.key ? " is-active" : ""
                    }`}
                    onClick={() => setGranularity(t.key)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="hero-pnl-body">
              <div>
                <div
                  className={`hero-pnl-value num ${
                    pnlCurrent.value > 0.005
                      ? "text-rise"
                      : pnlCurrent.value < -0.005
                      ? "text-fall"
                      : ""
                  }`}
                >
                  {pnlCurrent.value >= 0 ? "+" : "-"}¥{fmtMoney(Math.abs(pnlCurrent.value))}
                </div>
                <div className="hero-pnl-sub">{pnlSub}</div>
              </div>
              {pnlBars && (
                <svg
                  className="hero-pnl-bars"
                  width="200"
                  height="44"
                  viewBox="0 0 200 44"
                  role="img"
                  aria-label="近期盈亏柱状示意，红色为正、绿色为负"
                >
                  <line
                    x1="0"
                    y1="22"
                    x2="200"
                    y2="22"
                    stroke="var(--border)"
                    strokeWidth="1"
                  />
                  {pnlBars.map((b) => (
                    <rect
                      key={b.key}
                      x={b.x}
                      y={b.y}
                      width={b.w}
                      height={b.h}
                      rx="1"
                      fill={b.rise ? "var(--rise)" : "var(--fall)"}
                    />
                  ))}
                </svg>
              )}
            </div>
          </div>
        )}
        <div className="hero-metrics">
          <div className="hero-metric">
            <div className="hero-metric-label">本月收入</div>
            <div className="hero-metric-value num text-rise">
              +¥{fmtMoney(summary.income)}
            </div>
            <div className="hero-metric-sub">{monthLabel(month)}</div>
          </div>
          <div className="hero-metric">
            <div className="hero-metric-label">本月支出</div>
            <div className="hero-metric-value num">
              ¥{fmtMoney(summary.expense)}
            </div>
            <div className="hero-metric-sub">纯消费口径，投资不算支出</div>
          </div>
          <div className="hero-metric">
            <div className="hero-metric-label">本月结余</div>
            <div
              className={`hero-metric-value num ${
                balance > 0 ? "text-rise" : balance < 0 ? "text-fall" : ""
              }`}
            >
              {balance >= 0 ? "+" : ""}¥{fmtMoney(balance)}
            </div>
            <div className="hero-metric-sub">收入 − 支出</div>
          </div>
          <div className="hero-metric">
            <div className="hero-metric-label">本月投资已实现</div>
            <div
              className={`hero-metric-value num ${
                invRealized > 0
                  ? "text-rise"
                  : invRealized < 0
                  ? "text-fall"
                  : ""
              }`}
            >
              {invRealized >= 0 ? "+" : "-"}¥{fmtMoney(Math.abs(invRealized))}
            </div>
            <div className="hero-metric-sub">清仓盈亏，不计入现金结余</div>
          </div>
        </div>
      </div>

      <div className="card section-gap">
        <div
          className="card-title"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          我的账户
          <div style={{ display: "flex", gap: 12 }}>
            <button className="mini-link" onClick={() => setShowReconcile(true)}>
              按当前余额校准
            </button>
            <button className="mini-link" onClick={openOpeningModal}>
              设置期初
            </button>
          </div>
        </div>
        {accounts.map((a) => (
          <div key={a.id} className="account-row">
            <span className="account-name">{a.name}</span>
            <span className="account-opening">
              期初 ¥{fmtMoney(a.opening_balance)}
            </span>
            <span className="account-balance num">
              ¥{fmtMoney(a.balance)}
            </span>
          </div>
        ))}
      </div>

      <div className="grid-2 section-gap">
        <div className="card">
          <div className="card-title">资产配置</div>
          {netWorth > 0 ? (
            <Chart option={allocOption} height={240} />
          ) : (
            <div className="empty">
              <div className="empty-sub">录入数据后展示现金 / 基金 / 股票占比</div>
            </div>
          )}
        </div>
        <div className="card">
          <div
            className="card-title"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            投资收益曲线
            <Link to="/review" className="mini-link">
              去复盘 <IconChevronRight size={12} />
            </Link>
          </div>
          {inv.curve.length > 1 ? (
            <Chart option={curveOption} height={240} />
          ) : (
            <div className="empty">
              <div className="empty-sub">
                录入投资交易并同步行情后，这里会画出收益曲线
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <div
          className="card-title"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          最近流水
          <Link to="/transactions" className="mini-link">
            全部 <IconChevronRight size={12} />
          </Link>
        </div>
        {recent.length === 0 ? (
          <div className="empty">
            <div className="empty-title">还没有流水</div>
            <div className="empty-sub">点右上角「记一笔」开始吧</div>
          </div>
        ) : (
          <ul className="txn-list">
            {recent.map((t) => (
              <li key={t.id} className="txn-row">
                <span className="txn-date">{shortDate(t.date)}</span>
                <span className="txn-cat">
                  {t.type === "transfer" ? "转账" : t.category_name ?? "未分类"}
                </span>
                <span className="txn-note">{t.note}</span>
                <span className="txn-account">
                  {t.type === "transfer"
                    ? `${t.account_name} → ${t.to_account_name}`
                    : t.account_name}
                </span>
                <span
                  className="txn-amount num"
                  style={{
                    color:
                      t.type === "income"
                        ? "var(--rise)"
                        : t.type === "transfer"
                        ? "var(--text-secondary)"
                        : "var(--text-primary)",
                  }}
                >
                  {t.type === "income" ? "+" : t.type === "expense" ? "-" : ""}
                  ¥{fmtMoney(t.amount)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {showReconcile && (
        <ReconcileModal
          accounts={accounts}
          onClose={() => setShowReconcile(false)}
          onSaved={async () => {
            setShowReconcile(false);
            setAccounts(await listAccounts());
            await loadInvestments();
          }}
        />
      )}
      {showOpening && (
        <div className="modal-mask" onClick={() => setShowOpening(false)}>
          <div
            className="modal"
            style={{ width: 540 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-title">设置初始资产</div>
            <div className="modal-sub">
              填你开始记账那一刻的实际情况：现金类填账户余额，
              投资类填当前持仓。这些都不算收入，不影响本月收支统计。
            </div>

            <div className="section-divider">账户余额（含公积金）</div>
            {accounts.map((a) => (
              <div key={a.id} className="field" style={{ marginBottom: 12 }}>
                <label className="field-label">{a.name}</label>
                <input
                  className="input"
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="0.00"
                  value={drafts[a.id] ?? ""}
                  onChange={(e) =>
                    setDrafts((d) => ({ ...d, [a.id]: e.target.value }))
                  }
                />
              </div>
            ))}

            <div className="section-divider">
              投资持仓（基金 / 股票）
              <button
                className="mini-link"
                onClick={() =>
                  setHoldings((hs) => [
                    ...hs,
                    {
                      key: ++holdingKey.current,
                      type: "fund",
                      code: "",
                      name: "",
                      shares: "",
                      price: "",
                    },
                  ])
                }
              >
                + 添加持仓
              </button>
            </div>
            {holdings.length === 0 ? (
              <div
                style={{
                  fontSize: 13,
                  color: "var(--text-tertiary)",
                  marginBottom: 8,
                }}
              >
                开始记账前已持有的基金/股票在这里录入，没有可跳过。
              </div>
            ) : (
              <>
                {holdings.map((h) => (
                  <div key={h.key}>
                    <div className="holding-row">
                      <select
                        className="select"
                        value={h.type}
                        onChange={(e) =>
                          updateHolding(h.key, {
                            type: e.target.value as "fund" | "stock",
                            name: "",
                          })
                        }
                      >
                        <option value="fund">基金</option>
                        <option value="stock">股票</option>
                      </select>
                      <input
                        className="input"
                        placeholder="代码"
                        value={h.code}
                        onChange={(e) =>
                          updateHolding(h.key, { code: e.target.value })
                        }
                        onBlur={() => lookupHolding(h)}
                      />
                      <input
                        className="input"
                        type="number"
                        min="0"
                        placeholder="持有份额"
                        value={h.shares}
                        onChange={(e) =>
                          updateHolding(h.key, { shares: e.target.value })
                        }
                      />
                      <input
                        className="input"
                        type="number"
                        min="0"
                        step="0.0001"
                        placeholder="成本单价"
                        value={h.price}
                        onChange={(e) =>
                          updateHolding(h.key, { price: e.target.value })
                        }
                      />
                      <button
                        className="holding-del"
                        title="删除此行"
                        onClick={() =>
                          setHoldings((hs) => hs.filter((x) => x.key !== h.key))
                        }
                      >
                        ×
                      </button>
                    </div>
                    {h.name && <div className="holding-name">{h.name}</div>}
                  </div>
                ))}
                <div className="field" style={{ marginTop: 8 }}>
                  <label className="field-label">
                    建仓日期（填大概的真实买入日期，收益曲线会从该日期画起；不扣减现金）
                  </label>
                  <input
                    className="input"
                    type="date"
                    value={holdingDate}
                    onChange={(e) => setHoldingDate(e.target.value)}
                  />
                </div>
              </>
            )}

            <div className="modal-actions">
              <button
                className="btn btn-ghost"
                onClick={() => setShowOpening(false)}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={savingOpening}
                onClick={saveOpening}
              >
                {savingOpening ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
