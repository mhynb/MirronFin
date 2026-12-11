import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  addInvestmentTxn,
  addTransaction,
  getOrCreateAsset,
  listAccounts,
  listAssets,
  listCategories,
  listInvestmentTxns,
} from "../lib/db";
import { computeHolding } from "../lib/analytics";
import { todayStr } from "../lib/format";
import {
  fetchFundHistory,
  fetchFundInfo,
  fetchStockInfo,
  navForPurchase,
  navOnDate,
  toTencentCode,
} from "../lib/market";
import type {
  Account,
  Asset,
  AssetType,
  Category,
  InvestTxnType,
  TxnType,
} from "../lib/types";

const TYPE_TABS: { key: TxnType; label: string }[] = [
  { key: "expense", label: "支出" },
  { key: "income", label: "收入" },
  { key: "transfer", label: "转账" },
];

const INV_TABS: { key: InvestTxnType; label: string }[] = [
  { key: "buy", label: "申购" },
  { key: "sell", label: "赎回" },
  { key: "dividend", label: "红利再投" },
];

/** 两个日期相差几天（用于判断净值点是否落在可接受的确认窗口内） */
function dayGap(a: string, b: string): number {
  return Math.abs((new Date(a).getTime() - new Date(b).getTime()) / 86400000);
}

/** 金额/份额千分位，避免一长串数字看不出量级 */
function fmtNum(n: number, d = 2): string {
  return n.toLocaleString("zh-CN", {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  });
}

export default function EntryPage() {
  const [mode, setMode] = useState<"cash" | "invest">("cash");
  const [accounts, setAccounts] = useState<Account[]>([]);

  useEffect(() => {
    listAccounts().then((accs) => {
      setAccounts(accs);
      if (accs.length > 0) setAccountId(accs[0].id);
    });
  }, []);

  // ---------- 日常收支表单 ----------

  const [type, setType] = useState<TxnType>("expense");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayStr());
  const [accountId, setAccountId] = useState<number | "">("");
  const [toAccountId, setToAccountId] = useState<number | "">("");
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);
  const [status, setStatus] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    listCategories().then(setCategories);
  }, []);

  const visibleCats = categories.filter(
    (c) => c.type === (type === "income" ? "income" : "expense")
  );

  function switchType(t: TxnType) {
    setType(t);
    setCategoryId(null);
    setStatus(null);
  }

  async function submitCash() {
    const value = parseFloat(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setStatus({ kind: "error", text: "请输入大于 0 的金额" });
      return;
    }
    if (accountId === "") {
      setStatus({ kind: "error", text: "请选择账户" });
      return;
    }
    if (type === "transfer") {
      if (toAccountId === "" || toAccountId === accountId) {
        setStatus({ kind: "error", text: "转出和转入账户不能相同" });
        return;
      }
    } else if (categoryId === null) {
      setStatus({ kind: "error", text: "请选择分类" });
      return;
    }
    setSaving(true);
    try {
      await addTransaction({
        date,
        account_id: accountId,
        category_id: type === "transfer" ? null : categoryId,
        amount: value,
        type,
        to_account_id: type === "transfer" ? (toAccountId as number) : null,
        note: note.trim(),
      });
      setStatus({ kind: "success", text: "已记下这一笔" });
      setAmount("");
      setNote("");
    } catch (e) {
      setStatus({ kind: "error", text: `保存失败：${String(e)}` });
    } finally {
      setSaving(false);
    }
  }

  // ---------- 投资交易表单 ----------

  const [invType, setInvType] = useState<InvestTxnType>("buy");
  const [assetType, setAssetType] = useState<AssetType>("fund");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [invDate, setInvDate] = useState(todayStr());
  const [price, setPrice] = useState("");
  const [shares, setShares] = useState("");
  const [invAmount, setInvAmount] = useState("");
  const [amountTouched, setAmountTouched] = useState(false);
  const [priceTouched, setPriceTouched] = useState(false);
  const [invAccountId, setInvAccountId] = useState<number | "">("");
  const [assets, setAssets] = useState<Asset[]>([]);
  const [looking, setLooking] = useState(false);
  const [invStatus, setInvStatus] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const [invSaving, setInvSaving] = useState(false);
  /**
   * 记账方式（三种）。
   * - shares：原记法，填净值 + 份额（赎回必须用它，红利再投也行）
   * - amount：按金额记，份额由申购日净值折算（2026-10-19 加，解决"隔几天才补录"）
   * - snapshot：按现状记（2026-10-25 加）。一次性把已持有的仓位记进来：
   *   份数 + 成本单价（两者任填两个，第三个自动算），只解决"我现在有多少、成本多少"，
   *   **不推算买入日期**——那需要每笔的时间和净值，凭份额和均价反推是多解的。
   *   代价也明说：这段持仓的历史曲线和 XIRR 从今天起算。
   */
  const [entryMode, setEntryMode] = useState<"shares" | "amount" | "snapshot">(
    "shares"
  );
  const [fee, setFee] = useState("");
  /** 申购日之后的第一个净值点；null = 净值还没公布 */
  const [navHint, setNavHint] = useState<{ nav: number; date: string } | null>(
    null
  );
  const [navLoading, setNavLoading] = useState(false);
  /** 按现状记：三个数字任意填两个，第三个自动算 */
  const [snapShares, setSnapShares] = useState("");
  const [snapPrice, setSnapPrice] = useState("");
  const [snapAmount, setSnapAmount] = useState("");

  const isFund = assetType === "fund";
  // 只有基金 + 非赎回才走「按金额记」：股票成交价当场就知道，不需要这套
  const amountMode =
    isFund && entryMode === "amount" && invType !== "sell";
  // 按现状只对「申购」有意义（赎回/红利再投是流水，不是仓位快照）
  const snapshotMode = entryMode === "snapshot" && invType === "buy";
  const feeNum = Math.max(0, parseFloat(fee) || 0);
  const amountNum = parseFloat(invAmount) || 0;
  const computedShares =
    navHint && amountNum - feeNum > 0
      ? Math.round(((amountNum - feeNum) / navHint.nav) * 100) / 100
      : 0;

  // 按现状记的三向联动：改份额→金额跟均价走；改均价→金额跟份额走；
  // 改金额→反过来补均价（有份额时）或补份额（只有均价时）。
  function onSnapShares(v: string) {
    setSnapShares(v);
    const s = parseFloat(v);
    const p = parseFloat(snapPrice);
    if (Number.isFinite(s) && s > 0 && Number.isFinite(p) && p > 0) {
      setSnapAmount((s * p).toFixed(2));
    }
  }
  function onSnapPrice(v: string) {
    setSnapPrice(v);
    const p = parseFloat(v);
    const s = parseFloat(snapShares);
    const a = parseFloat(snapAmount);
    if (Number.isFinite(p) && p > 0 && Number.isFinite(s) && s > 0) {
      setSnapAmount((s * p).toFixed(2));
    } else if (Number.isFinite(p) && p > 0 && Number.isFinite(a) && a > 0) {
      setSnapShares((a / p).toFixed(2));
    }
  }
  function onSnapAmount(v: string) {
    setSnapAmount(v);
    const a = parseFloat(v);
    const s = parseFloat(snapShares);
    const p = parseFloat(snapPrice);
    if (Number.isFinite(a) && a > 0 && Number.isFinite(s) && s > 0) {
      setSnapPrice((a / s).toFixed(4));
    } else if (Number.isFinite(a) && a > 0 && Number.isFinite(p) && p > 0) {
      setSnapShares((a / p).toFixed(2));
    }
  }

  /**
   * 库里这只标的的"现有状态"。记现状是**核对**，不是"再买一笔"——
   * 用户填的是"我现在总共有多少"，所以要拿它跟已有记录求差，
   * 只有差额才是一笔新的加仓（也只有差额该动现金）。
   */
  const [curHold, setCurHold] = useState<{
    shares: number;
    cost: number;
  } | null>(null);

  useEffect(() => {
    if (!snapshotMode) return;
    const c = code.trim();
    const local = assets.find((a) => a.code === c && a.type === assetType);
    if (!local) {
      setCurHold(null);
      return;
    }
    let cancelled = false;
    listInvestmentTxns(local.id)
      .then((ts) => {
        if (cancelled) return;
        const h = computeHolding(local, ts);
        setCurHold({ shares: h.shares, cost: h.cost });
      })
      .catch(() => {
        if (!cancelled) setCurHold(null);
      });
    return () => {
      cancelled = true;
    };
  }, [snapshotMode, code, assetType, assets]);

  useEffect(() => {
    listAssets().then(setAssets);
  }, []);

  // 目标值（用户填的"现在"）与差额（真正要记的那一笔）
  const snapS = parseFloat(snapShares) || 0;
  const snapP = parseFloat(snapPrice) || 0;
  const snapA = parseFloat(snapAmount) || 0;
  const targetCost = snapA > 0 ? snapA : snapS * snapP;
  const dShares = snapS - (curHold?.shares ?? 0);
  const dCost = targetCost - (curHold?.cost ?? 0);

  useEffect(() => {
    if (accounts.length > 0 && invAccountId === "")
      setInvAccountId(accounts[0].id);
  }, [accounts, invAccountId]);

  // 「记现状」只对申购有意义：赎回/红利再投是流水，不是仓位快照
  useEffect(() => {
    if (invType !== "buy" && entryMode === "snapshot") setEntryMode("shares");
    // 「按金额」靠净值折算，只对基金成立；股票按份额记
    if (!isFund && entryMode === "amount") setEntryMode("shares");
  }, [invType, entryMode, isFund]);

  // 金额自动 = 单价 × 份额（红利再投始终按净值折算，其余可手改）
  useEffect(() => {
    if (amountMode) return; // 按金额记时金额是主输入，别被反向覆盖
    if (amountTouched && invType !== "dividend") return;
    const p = parseFloat(price);
    const s = parseFloat(shares);
    if (Number.isFinite(p) && Number.isFinite(s) && p > 0 && s > 0) {
      setInvAmount((p * s).toFixed(2));
    }
  }, [price, shares, amountTouched, invType, amountMode]);

  // 「按金额记」：查申购日之后的第一个净值（老标的走本地快照 + 自动同步，
  // 新标的直接拉线上历史）。查不到 = 净值还没公布 → 允许先存成待确认。
  useEffect(() => {
    if (!amountMode) {
      setNavHint(null);
      return;
    }
    const c = code.trim();
    if (!c || !invDate) {
      setNavHint(null);
      return;
    }
    let cancelled = false;
    setNavLoading(true);
    (async () => {
      let hit: { nav: number; date: string } | null = null;
      try {
        const local = assets.find((a) => a.code === c && a.type === "fund");
        if (local) {
          hit = await navForPurchase(local, invDate);
        } else {
          const points = await fetchFundHistory(c);
          const p = points.find(
            (x) => x.date >= invDate && dayGap(x.date, invDate) <= 5
          );
          hit = p ? { nav: p.nav, date: p.date } : null;
        }
      } catch {
        hit = null;
      }
      if (!cancelled) {
        setNavHint(hit && hit.nav > 0 ? hit : null);
        setNavLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [amountMode, code, invDate, assets]);

  // 净值预填：已有标的 + 日期 → 当日净值（用户没手改过价格时）
  useEffect(() => {
    if (priceTouched) return;
    const c = code.trim();
    if (!c || !invDate) return;
    const local = assets.find((a) => a.code === c && a.type === assetType);
    if (!local) return;
    navOnDate(local, invDate).then((nav) => {
      if (nav) setPrice(String(nav));
    });
  }, [code, assetType, invDate, assets, priceTouched]);

  function fillAsset(a: Asset) {
    setAssetType(a.type);
    setCode(a.code);
    setName(a.name);
    setPriceTouched(false);
    setInvStatus(null);
  }

  async function resolveAsset() {
    const c = code.trim();
    if (!c) return;
    const local = assets.find((a) => a.code === c && a.type === assetType);
    if (local) {
      setName(local.name);
      return;
    }
    setLooking(true);
    try {
      if (assetType === "fund") {
        const info = await fetchFundInfo(c);
        if (info) {
          setName(info.name);
          if (!priceTouched) setPrice(String(info.nav));
        } else {
          setInvStatus({ kind: "error", text: "没查到这个基金代码" });
        }
      } else {
        const info = await fetchStockInfo(toTencentCode(c));
        if (info && Number.isFinite(info.price)) {
          setName(info.name);
          if (!priceTouched) setPrice(String(info.price));
        } else {
          setInvStatus({ kind: "error", text: "没查到这个股票代码" });
        }
      }
    } catch {
      setInvStatus({ kind: "error", text: "联网查询失败，可手动填名称和价格" });
    } finally {
      setLooking(false);
    }
  }

  async function submitInvest() {
    const c = code.trim();
    const n = name.trim();

    // 按现状记：填的是"我现在总共有多少"，所以要和库里已有记录**求差**，
    // 只有差额才是一笔新的加仓、也只有差额才该动现金。
    if (snapshotMode) {
      if (!c || !n) {
        setInvStatus({ kind: "error", text: "请输入代码并确认标的名称" });
        return;
      }
      if (!(snapS > 0) || !(snapP > 0) || !(targetCost > 0)) {
        setInvStatus({
          kind: "error",
          text: "持有份额和成本单价都要大于 0（填两个，第三个会自动算）",
        });
        return;
      }
      if (invAccountId === "") {
        setInvStatus({ kind: "error", text: "请选择这笔加仓从哪个账户出的钱" });
        return;
      }
      setInvSaving(true);
      try {
        const localAsset = assets.find(
          (a) => a.code === c && a.type === assetType
        );
        const assetId = await getOrCreateAsset(c, n, assetType);
        const ts = await listInvestmentTxns(assetId);
        const cur = localAsset
          ? computeHolding(localAsset, ts)
          : { shares: 0, cost: 0 };
        const dS = snapS - cur.shares;
        const dC = targetCost - cur.cost;
        if (dS <= 0.005) {
          setInvStatus({
            kind: "error",
            text:
              cur.shares > 0
                ? `你现在填的份额（${snapS}）不比库里记录的（${cur.shares.toFixed(
                    2
                  )}）多，这不像加仓。要减少份额请用「按份额」记一笔赎回，或先核对旧记录。`
                : "份额要大于 0",
          });
          return;
        }
        if (dC <= 0) {
          setInvStatus({
            kind: "error",
            text: `累计投入（${targetCost}）不比库里记录的（${cur.cost.toFixed(
              2
            )}）多，请检查份额和均价是不是填反了`,
          });
          return;
        }
        await addInvestmentTxn({
          asset_id: assetId,
          date: invDate,
          type: "buy",
          amount: Math.round(dC * 100) / 100,
          shares: Math.round(dS * 100) / 100,
          price: Math.round((dC / dS) * 10000) / 10000,
          account_id: invAccountId as number, // 差额是真金白银出去的，要扣现金
          pending: 0,
        });
        setAssets(await listAssets());
        const acctName =
          accounts.find((a) => a.id === invAccountId)?.name ?? "账户";
        setInvStatus({
          kind: "success",
          text: `已补记差额：+${(Math.round(dS * 100) / 100).toLocaleString(
            "zh-CN"
          )} 份 / ¥${(Math.round(dC * 100) / 100).toLocaleString(
            "zh-CN"
          )}，已从「${acctName}」扣`,
        });
        setCurHold({ shares: snapS, cost: targetCost });
        setSnapShares("");
        setSnapPrice("");
        setSnapAmount("");
      } catch (e) {
        setInvStatus({ kind: "error", text: `保存失败：${String(e)}` });
      } finally {
        setInvSaving(false);
      }
      return;
    }

    let p = parseFloat(price);
    let s = parseFloat(shares);
    let pending = 0;
    if (!c || !n) {
      setInvStatus({ kind: "error", text: "请输入代码并确认标的名称" });
      return;
    }
    if (amountMode) {
      // 按金额记：份额由净值折算；净值还没公布就先存成待确认
      if (!(amountNum > 0)) {
        setInvStatus({ kind: "error", text: "请输入这笔花了多少钱" });
        return;
      }
      if (navHint && computedShares > 0) {
        p = navHint.nav;
        s = computedShares;
      } else {
        p = 0;
        s = 0;
        pending = 1;
      }
    } else if (
      !Number.isFinite(p) ||
      p <= 0 ||
      !Number.isFinite(s) ||
      s <= 0
    ) {
      setInvStatus({ kind: "error", text: "单价和份额都要大于 0" });
      return;
    }
    if (invType !== "dividend" && invAccountId === "") {
      setInvStatus({ kind: "error", text: "请选择资金账户" });
      return;
    }
    let amt = parseFloat(invAmount);
    if (amountMode) amt = amountNum;
    else if (!Number.isFinite(amt) || amt <= 0 || invType === "dividend")
      amt = p * s;
    setInvSaving(true);
    try {
      const assetId = await getOrCreateAsset(c, n, assetType);
      await addInvestmentTxn({
        asset_id: assetId,
        date: invDate,
        type: invType,
        amount: amt,
        shares: s,
        price: p,
        account_id: invType === "dividend" ? null : (invAccountId as number),
        pending,
      });
      setAssets(await listAssets());
      setInvStatus({
        kind: "success",
        text: pending
          ? "已记下金额 —— 净值公布后会自动补上份额，不用回来填"
          : "已记下这笔投资",
      });
      setShares("");
      setInvAmount("");
      setAmountTouched(false);
      setFee("");
      setPrice("");
      setPriceTouched(false);
    } catch (e) {
      setInvStatus({ kind: "error", text: `保存失败：${String(e)}` });
    } finally {
      setInvSaving(false);
    }
  }

  const frequent = assets.slice(0, 6);

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-title">录入</div>
          <div className="page-sub">记一笔，让数据替你复盘</div>
        </div>
      </div>

      <div style={{ textAlign: "center", marginBottom: 20 }}>
        <div className="segmented">
          <button
            className={mode === "cash" ? "active" : ""}
            onClick={() => setMode("cash")}
          >
            记收支
          </button>
          <button
            className={mode === "invest" ? "active" : ""}
            onClick={() => setMode("invest")}
          >
            记投资
          </button>
        </div>
      </div>

      {mode === "cash" ? (
        <div className="card entry-card section-gap">
          <div style={{ textAlign: "center", marginBottom: 24 }}>
            <div className="segmented">
              {TYPE_TABS.map((t) => (
                <button
                  key={t.key}
                  className={type === t.key ? "active" : ""}
                  onClick={() => switchType(t.key)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ marginBottom: 24 }}>
            <input
              className="amount-input"
              type="text"
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              autoFocus
            />
          </div>

          <div className="form-grid">
            <div className="field">
              <span className="field-label">日期</span>
              <input
                type="date"
                className="input"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </div>

            {type === "transfer" ? (
              <>
                <div className="field">
                  <span className="field-label">转出账户</span>
                  <select
                    className="select"
                    value={accountId}
                    onChange={(e) => setAccountId(Number(e.target.value))}
                  >
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field span-2">
                  <span className="field-label">转入账户</span>
                  <select
                    className="select"
                    value={toAccountId}
                    onChange={(e) => setToAccountId(Number(e.target.value))}
                  >
                    <option value="">请选择</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ) : (
              <div className="field">
                <span className="field-label">账户</span>
                <select
                  className="select"
                  value={accountId}
                  onChange={(e) => setAccountId(Number(e.target.value))}
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {type !== "transfer" && (
              <div className="field span-2">
                <span className="field-label">分类</span>
                <div className="chips">
                  {visibleCats.map((c) => (
                    <button
                      key={c.id}
                      className={`chip ${categoryId === c.id ? "active" : ""}`}
                      onClick={() => setCategoryId(c.id)}
                    >
                      {c.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="field span-2">
              <span className="field-label">备注（可选）</span>
              <input
                className="input"
                placeholder="一句话说明这笔钱"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
          </div>

          <div style={{ marginTop: 24 }}>
            {status && (
              <div
                className={`toast ${
                  status.kind === "success" ? "toast-success" : "toast-error"
                }`}
              >
                {status.text}
                {status.kind === "success" && (
                  <Link to="/transactions" style={{ color: "inherit" }}>
                    查看流水
                  </Link>
                )}
              </div>
            )}
            <button
              className="btn btn-primary btn-lg"
              style={{ width: "100%" }}
              onClick={submitCash}
              disabled={saving}
            >
              {saving ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      ) : (
        <div className="card entry-card section-gap">
          <div style={{ textAlign: "center", marginBottom: 24 }}>
            <div className="segmented">
              {INV_TABS.map((t) => (
                <button
                  key={t.key}
                  className={invType === t.key ? "active" : ""}
                  onClick={() => {
                    setInvType(t.key);
                    setInvStatus(null);
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {frequent.length > 0 && (
            <div className="field" style={{ marginBottom: 16 }}>
              <span className="field-label">常用标的</span>
              <div className="chips">
                {frequent.map((a) => (
                  <button
                    key={a.id}
                    className={`chip ${code === a.code ? "active" : ""}`}
                    onClick={() => fillAsset(a)}
                  >
                    {a.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="form-grid">
            <div className="field">
              <span className="field-label">类型</span>
              <div className="segmented" style={{ width: "100%" }}>
                <button
                  style={{ flex: 1 }}
                  className={assetType === "fund" ? "active" : ""}
                  onClick={() => setAssetType("fund")}
                >
                  基金
                </button>
                <button
                  style={{ flex: 1 }}
                  className={assetType === "stock" ? "active" : ""}
                  onClick={() => setAssetType("stock")}
                >
                  股票
                </button>
              </div>
            </div>
            <div className="field">
              <span className="field-label">代码</span>
              <input
                className="input"
                placeholder={assetType === "fund" ? "如 110022" : "如 600519"}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value);
                  setPriceTouched(false);
                }}
                onBlur={resolveAsset}
                list="known-assets"
              />
              <datalist id="known-assets">
                {assets
                  .filter((a) => a.type === assetType)
                  .map((a) => (
                    <option key={a.id} value={a.code}>
                      {a.name}
                    </option>
                  ))}
              </datalist>
            </div>
            <div className="field">
              <span className="field-label">名称</span>
              <input
                className="input"
                placeholder={looking ? "查询中…" : "填代码后自动带出"}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="field">
              <span className="field-label">日期</span>
              <input
                type="date"
                className="input"
                value={invDate}
                onChange={(e) => setInvDate(e.target.value)}
              />
            </div>
            {/* 记账方式：三种各管一个场景，不是互相替代的关系。
                「按金额」要靠净值折算，所以只对基金可用。 */}
            <div className="field span-2">
              <span className="field-label">记什么</span>
              <div className="segmented" style={{ width: "100%" }}>
                <button
                  type="button"
                  style={{ flex: 1 }}
                  className={entryMode === "shares" ? "active" : ""}
                  onClick={() => setEntryMode("shares")}
                >
                  按份额
                </button>
                <button
                  type="button"
                  style={{ flex: 1 }}
                  className={entryMode === "amount" ? "active" : ""}
                  onClick={() => isFund && setEntryMode("amount")}
                  disabled={!isFund}
                  title={
                    isFund
                      ? "填花了多少钱，按申购日净值自动折算份额"
                      : "股票成交价当场就知道，按份额记"
                  }
                >
                  按金额
                </button>
                <button
                  type="button"
                  style={{ flex: 1 }}
                  className={entryMode === "snapshot" ? "active" : ""}
                  onClick={() => setEntryMode("snapshot")}
                  disabled={invType !== "buy"}
                  title="已有持仓：填当前份额和成本，不猜买入日期"
                >
                  记现状
                </button>
              </div>
            </div>
            {snapshotMode ? (
              <>
                <div className="field">
                  <span className="field-label">
                    {assetType === "stock" ? "现在持有多少股" : "现在持有多少份"}
                  </span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={snapShares}
                    onChange={(e) => onSnapShares(e.target.value)}
                  />
                </div>
                <div className="field">
                  <span className="field-label">成本单价（均价）</span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="0.0000"
                    value={snapPrice}
                    onChange={(e) => onSnapPrice(e.target.value)}
                  />
                </div>
                <div className="field">
                  <span className="field-label">累计投入</span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="自动 = 份额 × 均价"
                    value={snapAmount}
                    onChange={(e) => onSnapAmount(e.target.value)}
                  />
                </div>
                <div className="form-summary">
                  {!code.trim() ? (
                    "先填代码。这里填的是「我现在总共有多少」，不是这一笔买了多少。"
                  ) : !(snapS > 0) ? (
                    "三个数填两个，第三个自动算。"
                  ) : curHold === null ? (
                    <>
                      库里没有这只的记录 → 按建仓记{" "}
                      <strong className="form-summary-strong">
                        {fmtNum(snapS)} 份 / ¥{fmtNum(targetCost)}
                      </strong>
                      ，并从所选账户扣。
                    </>
                  ) : (
                    <>
                      库里现有 {fmtNum(curHold.shares)} 份 / ¥
                      {fmtNum(curHold.cost)}
                      {dShares > 0.005 && dCost > 0 ? (
                        <>
                          {" → 本次补差额 "}
                          <strong className="form-summary-strong">
                            +{fmtNum(dShares)} 份 / +¥{fmtNum(dCost)}
                          </strong>
                          ，从所选账户扣。
                        </>
                      ) : (
                        <span style={{ color: "var(--danger)" }}>
                          {" → 填的份额或成本不比库里多，这不像加仓。"}
                        </span>
                      )}
                    </>
                  )}
                </div>
              </>
            ) : amountMode ? (
              <>
                <div className="field">
                  <span className="field-label">
                    {invType === "dividend" ? "分红金额" : "花了多少钱"}
                  </span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={invAmount}
                    onChange={(e) => {
                      setInvAmount(e.target.value);
                      setAmountTouched(true);
                    }}
                  />
                </div>
                {invType === "buy" && (
                  <div className="field">
                    <span className="field-label">申购费（可留空）</span>
                    <input
                      className="input"
                      type="text"
                      inputMode="decimal"
                      placeholder="0，C 类份额一般是 0"
                      value={fee}
                      onChange={(e) => setFee(e.target.value)}
                    />
                  </div>
                )}
                <div className="form-summary">
                  {navLoading ? (
                    "正在查这一天的净值…"
                  ) : navHint ? (
                    <>
                      按 <strong>{navHint.date}</strong> 净值{" "}
                      <strong>{navHint.nav}</strong> 折算 ≈{" "}
                      <strong className="form-summary-strong">
                        {fmtNum(computedShares)} 份
                      </strong>
                      {feeNum > 0 && `（已扣 ${fmtNum(feeNum)} 元申购费）`}
                    </>
                  ) : (
                    <>
                      这之后的净值还没公布。照常保存：先记金额，
                      <strong>净值出来后自动补份额</strong>。
                    </>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="field">
                  <span className="field-label">
                    {assetType === "fund" ? "净值" : "成交单价"}
                  </span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="0.000"
                    value={price}
                    onChange={(e) => {
                      setPrice(e.target.value);
                      setPriceTouched(true);
                    }}
                  />
                </div>
                <div className="field">
                  <span className="field-label">
                    份额{assetType === "stock" ? "（股数）" : ""}
                  </span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={shares}
                    onChange={(e) => setShares(e.target.value)}
                  />
                </div>
                <div className="field">
                  <span className="field-label">金额</span>
                  <input
                    className="input"
                    type="text"
                    inputMode="decimal"
                    placeholder="自动 = 单价 × 份额"
                    value={invAmount}
                    onChange={(e) => {
                      setInvAmount(e.target.value);
                      setAmountTouched(true);
                    }}
                    readOnly={invType === "dividend"}
                  />
                </div>
              </>
            )}
            {invType !== "dividend" ? (
              <div className="field">
                <span className="field-label">
                  {snapshotMode ? "差额从哪个账户出" : "资金账户"}
                </span>
                <select
                  className="select"
                  value={invAccountId}
                  onChange={(e) => setInvAccountId(Number(e.target.value))}
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="field">
                <span className="field-label">说明</span>
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--text-secondary)",
                    paddingTop: 8,
                  }}
                >
                  金额 = 份额 × 当日净值，仅作记录，不动现金
                </div>
              </div>
            )}
          </div>

          <div style={{ marginTop: 24 }}>
            {invStatus && (
              <div
                className={`toast ${
                  invStatus.kind === "success" ? "toast-success" : "toast-error"
                }`}
              >
                {invStatus.text}
                {invStatus.kind === "success" && (
                  <Link to="/holdings" style={{ color: "inherit" }}>
                    查看持仓
                  </Link>
                )}
              </div>
            )}
            <button
              className="btn btn-primary btn-lg"
              style={{ width: "100%" }}
              onClick={submitInvest}
              disabled={invSaving}
            >
              {invSaving ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
