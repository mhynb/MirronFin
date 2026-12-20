import type {
  Account,
  Asset,
  ClosePoint,
  InvestmentTxn,
  NavPoint,
  Transaction,
} from "./types";

/**
 * 收益算法（设计文档 §3.5）：
 * - XIRR 资金加权收益率（核心指标，考虑每笔资金进出时间）
 * - 最大回撤（基于每日组合市值序列）
 * - 分区间收益（期初/期末市值 + 区间现金流合成 XIRR）
 * vs 沪深300 曲线使用「按当日资金流调整」的日收益累乘。
 */

function dateMs(d: string): number {
  const [y, m, dd] = d.split("-").map(Number);
  return Date.UTC(y, m - 1, dd);
}

const byDateId = (a: InvestmentTxn, b: InvestmentTxn) =>
  a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id;

// ---------- 持仓推导 ----------

export interface Holding {
  asset: Asset;
  shares: number; // 当前份额
  cost: number; // 持有成本（移动加权平均）
  realized: number; // 已实现收益（赎回落袋部分）
  trades: InvestmentTxn[];
}

export function computeHolding(
  asset: Asset,
  trades: InvestmentTxn[]
): Holding {
  const sorted = [...trades].sort(byDateId);
  let shares = 0;
  let cost = 0;
  let realized = 0;
  for (const t of sorted) {
    // 待确认的申购：钱已花出去，但份额还没公布。跳过，否则会算成
    // "成本 +2000、份额 0" 的假亏损（现金侧仍会扣，见 cashSeries）。
    if (t.pending) continue;
    if (t.type === "buy") {
      cost += t.amount;
      shares += t.shares;
    } else if (t.type === "sell") {
      const avg = shares > 0 ? cost / shares : 0;
      const costOut = avg * t.shares;
      realized += t.amount - costOut;
      cost = Math.max(0, cost - costOut);
      shares = Math.max(0, shares - t.shares);
    } else {
      // dividend：红利再投，份额累加、成本不变（设计文档 §3.3）
      shares += t.shares;
    }
  }
  return { asset, shares, cost, realized, trades: sorted };
}

/** 当月投资已实现盈亏：每个 asset 按平均成本法算当月 sell 的盈亏之和 */
export function monthRealized(trades: InvestmentTxn[], month: string): number {
  const byAsset = new Map<number, InvestmentTxn[]>();
  for (const t of trades) {
    if (!byAsset.has(t.asset_id)) byAsset.set(t.asset_id, []);
    byAsset.get(t.asset_id)!.push(t);
  }
  let total = 0;
  for (const ts of byAsset.values()) {
    const sorted = [...ts].sort(byDateId);
    let shares = 0;
    let cost = 0;
    for (const t of sorted) {
      if (t.pending) continue; // 待确认申购不参与已实现盈亏
      if (t.type === "buy") {
        cost += t.amount;
        shares += t.shares;
      } else if (t.type === "sell") {
        const avg = shares > 0 ? cost / shares : 0;
        const costOut = avg * t.shares;
        if (t.date.slice(0, 7) === month) total += t.amount - costOut;
        cost = Math.max(0, cost - costOut);
        shares = Math.max(0, shares - t.shares);
      } else {
        shares += t.shares;
      }
    }
  }
  return total;
}

// ---------- XIRR ----------

export interface CashFlow {
  date: string;
  amount: number; // 负=投入，正=收回
}

export function xirr(flows: CashFlow[]): number | null {
  const f = flows.filter((x) => x.amount !== 0);
  if (!f.some((x) => x.amount < 0) || !f.some((x) => x.amount > 0)) return null;
  const t0 = Math.min(...f.map((x) => dateMs(x.date)));
  const npv = (r: number) =>
    f.reduce(
      (s, x) => s + x.amount / Math.pow(1 + r, (dateMs(x.date) - t0) / 31557600000),
      0
    );
  let lo = -0.9999;
  let hi = 10;
  let flo = npv(lo);
  const fhi = npv(hi);
  if (flo * fhi > 0) return null;
  for (let i = 0; i < 120; i++) {
    const mid = (lo + hi) / 2;
    const fm = npv(mid);
    if (Math.abs(fm) < 1e-10) return mid;
    if (flo * fm < 0) {
      hi = mid;
    } else {
      lo = mid;
      flo = fm;
    }
  }
  return (lo + hi) / 2;
}

// ---------- 市值序列 ----------

export interface ValuePoint {
  date: string;
  value: number;
}

/** 单标的每日市值：净值日 × 当日累计份额（非净值日的交易顺延到下一净值日生效） */
export function buildAssetValueSeries(
  trades: InvestmentTxn[],
  navs: NavPoint[]
): ValuePoint[] {
  if (trades.length === 0 || navs.length === 0) return [];
  const sorted = [...trades].sort(byDateId);
  const firstDate = sorted[0].date;
  const points: ValuePoint[] = [];
  let ti = 0;
  let shares = 0;
  for (const n of navs) {
    if (n.date < firstDate) continue;
    while (ti < sorted.length && sorted[ti].date <= n.date) {
      const t = sorted[ti];
      if (t.type === "sell") shares -= t.shares;
      else shares += t.shares;
      ti++;
    }
    points.push({ date: n.date, value: Math.max(0, shares) * n.nav });
  }
  // 建仓日 ≥ 最后净值日时（净值当晚才公布），用最新净值补"今天"的点，
  // 否则序列整个为空 → 复盘页市值 0、XIRR 算出 -100%（真实踩过的坑）
  const lastNav = navs[navs.length - 1];
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(now.getDate()).padStart(2, "0")}`;
  if (lastNav && today > lastNav.date) {
    while (ti < sorted.length) {
      const t = sorted[ti];
      if (t.type === "sell") shares -= t.shares;
      else shares += t.shares;
      ti++;
    }
    if (shares > 0) {
      points.push({ date: today, value: shares * lastNav.nav });
    }
  }
  return points;
}

/** 多标的合并为组合每日市值（不同交易日历时按前值顺延） */
export function mergeSeries(perAsset: ValuePoint[][]): ValuePoint[] {
  const dates = [
    ...new Set(perAsset.flatMap((s) => s.map((p) => p.date))),
  ].sort();
  const idx = perAsset.map(() => 0);
  const last = perAsset.map(() => 0);
  const out: ValuePoint[] = [];
  for (const d of dates) {
    for (let i = 0; i < perAsset.length; i++) {
      while (idx[i] < perAsset[i].length && perAsset[i][idx[i]].date <= d) {
        last[i] = perAsset[i][idx[i]].value;
        idx[i]++;
      }
    }
    out.push({ date: d, value: last.reduce((a, b) => a + b, 0) });
  }
  return out;
}

export function valueAtOrBefore(series: ValuePoint[], date: string): number {
  let v = 0;
  for (const p of series) {
    if (p.date <= date) v = p.value;
    else break;
  }
  return v;
}

// ---------- 收益指标 ----------

/** 全部交易合成组合 XIRR 现金流（期末以当前市值作为收回） */
export function portfolioFlows(
  trades: InvestmentTxn[],
  endDate: string,
  endValue: number
): CashFlow[] {
  const flows: CashFlow[] = [];
  for (const t of trades) {
    if (t.type === "buy") flows.push({ date: t.date, amount: -t.amount });
    else if (t.type === "sell") flows.push({ date: t.date, amount: t.amount });
  }
  if (endValue > 0) flows.push({ date: endDate, amount: endValue });
  return flows;
}

/** 分区间年化收益：期初市值视为投入、期末市值视为收回、区间交易照实 */
export function periodXirr(
  series: ValuePoint[],
  trades: InvestmentTxn[],
  from: string,
  to: string
): number | null {
  const vFrom = valueAtOrBefore(series, from);
  const vTo = valueAtOrBefore(series, to);
  if (vFrom <= 0 && vTo <= 0) return null;
  const flows: CashFlow[] = [];
  if (vFrom > 0) flows.push({ date: from, amount: -vFrom });
  for (const t of trades) {
    if (t.date > from && t.date <= to) {
      if (t.type === "buy") flows.push({ date: t.date, amount: -t.amount });
      else if (t.type === "sell") flows.push({ date: t.date, amount: t.amount });
    }
  }
  if (vTo > 0) flows.push({ date: to, amount: vTo });
  return xirr(flows);
}

export interface Drawdown {
  pct: number;
  peakDate: string;
  troughDate: string;
}

export function maxDrawdown(series: ValuePoint[]): Drawdown | null {
  let peak = -Infinity;
  let peakDate = "";
  let best: Drawdown | null = null;
  for (const p of series) {
    if (p.value > peak) {
      peak = p.value;
      peakDate = p.date;
    }
    if (peak > 0) {
      const dd = (peak - p.value) / peak;
      if (!best || dd > best.pct) {
        best = { pct: dd, peakDate, troughDate: p.date };
      }
    }
  }
  return best;
}

/**
 * 把交易现金流归集到其后的第一个序列日期（与 buildAssetValueSeries 的生效规则一致）。
 * 二分查找要求 series 按日期升序 —— mergeSeries 的输出天然满足。
 */
function flowAtDates(
  series: ValuePoint[],
  trades: InvestmentTxn[],
  skipPending = false
): number[] {
  const flowAt = new Array<number>(series.length).fill(0);
  for (const t of trades) {
    if (skipPending && t.pending) continue;
    const f =
      t.type === "buy" ? t.amount : t.type === "sell" ? -t.amount : 0;
    if (f === 0) continue;
    let lo = 0;
    let hi = series.length - 1;
    let pos = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (series[mid].date >= t.date) {
        pos = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (pos >= 0) flowAt[pos] += f;
  }
  return flowAt;
}

/** 按当日资金流调整的累计收益曲线（vs 沪深300 用） */
export function flowAdjustedCumReturn(
  series: ValuePoint[],
  trades: InvestmentTxn[]
): ValuePoint[] {
  const flowAt = flowAtDates(series, trades);
  const out: ValuePoint[] = [];
  let cum = 1;
  for (let i = 0; i < series.length; i++) {
    const prev = i > 0 ? series[i - 1].value : 0;
    if (i === 0 || prev <= 0) {
      out.push({ date: series[i].date, value: 0 });
      continue;
    }
    const r = (series[i].value - flowAt[i]) / prev - 1;
    cum *= 1 + r;
    out.push({ date: series[i].date, value: cum - 1 });
  }
  return out;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * 组合每日盈亏金额（未卖出的浮动盈亏 + 当日落账部分）。
 * 口径：当日市值 − 当日净投入 − 前一日市值，只把市场变动算成「赚/亏」。
 * pending 申购份额未确认、市值不变，必须跳过其现金流，否则会造出等额假亏损。
 * 未公布净值的标的当日市值由 mergeSeries 按前值顺延，自然贡献 0，
 * 等它公布那天一次性落账 —— 与基金公司「按净值公布日归集」一致。
 */
export function dailyPnlSeries(
  series: ValuePoint[],
  trades: InvestmentTxn[]
): ValuePoint[] {
  const flowAt = flowAtDates(series, trades, true);
  const out: ValuePoint[] = [];
  for (let i = 0; i < series.length; i++) {
    const prev = i > 0 ? series[i - 1].value : 0;
    if (i === 0 || prev <= 0) {
      out.push({ date: series[i].date, value: 0 });
      continue;
    }
    out.push({
      date: series[i].date,
      value: round2(series[i].value - flowAt[i] - prev),
    });
  }
  return out;
}

export type PnlGranularity = "day" | "week" | "month" | "year";

export interface PnlBucket {
  key: string;
  from: string; // 周期内首个净值日
  to: string; // 周期内最后一个净值日
  value: number; // 盈亏金额
  flow: number; // 净投入（buy − sell），按交易日归集
}

/** 自然周以周一为起点，key 取周一日期 */
function pnlKey(date: string, g: PnlGranularity): string {
  if (g === "day") return date;
  if (g === "month") return date.slice(0, 7);
  if (g === "year") return date.slice(0, 4);
  const wday = new Date(dateMs(date)).getUTCDay();
  const monday = dateMs(date) - ((wday + 6) % 7) * 86400000;
  return new Date(monday).toISOString().slice(0, 10);
}

/** 按日 / 周 / 月 / 年聚合盈亏。空周期不生成 bucket，避免休市日冒出 ¥0.00 */
export function aggregatePnl(
  daily: ValuePoint[],
  trades: InvestmentTxn[],
  g: PnlGranularity
): PnlBucket[] {
  const buckets = new Map<string, PnlBucket>();
  for (const p of daily) {
    const key = pnlKey(p.date, g);
    let b = buckets.get(key);
    if (!b) {
      b = { key, from: p.date, to: p.date, value: 0, flow: 0 };
      buckets.set(key, b);
    }
    if (p.date < b.from) b.from = p.date;
    if (p.date > b.to) b.to = p.date;
    b.value += p.value;
  }
  for (const t of trades) {
    const f = t.type === "buy" ? t.amount : t.type === "sell" ? -t.amount : 0;
    if (f === 0) continue;
    const b = buckets.get(pnlKey(t.date, g));
    if (b) b.flow += f;
  }
  return [...buckets.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((b) => ({ ...b, value: round2(b.value), flow: round2(b.flow) }));
}

/** 每个净值日的估值覆盖度：当天有净值的标的市值 / 组合应有市值 */
export interface NavCoverage {
  date: string;
  covered: number;
  total: number;
  ratio: number;
}

/**
 * 「只数」会骗人：纳指 QDII 每日限购、单只金额很小，
 * 16 只没更新可能只占 18% 的钱。判定结算一律按市值占比。
 * navs 内部排序，避免调用方传倒序时整段被跳过（allocationTrend 的老坑）。
 */
export function navCoverageByDate(
  assets: Asset[],
  trades: InvestmentTxn[],
  navsByAsset: Map<number, NavPoint[]>,
  dates: string[]
): NavCoverage[] {
  const sortedNavs = new Map<number, NavPoint[]>();
  for (const [id, list] of navsByAsset) {
    sortedNavs.set(
      id,
      [...list].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    );
  }
  return dates.map((date) => {
    let covered = 0;
    let total = 0;
    for (const a of assets) {
      let shares = 0;
      for (const t of trades) {
        if (t.asset_id === a.id && t.date <= date)
          shares += t.type === "sell" ? -t.shares : t.shares;
      }
      let lastNav = 0;
      let hasNav = false;
      for (const n of sortedNavs.get(a.id) ?? []) {
        if (n.date > date) break;
        lastNav = n.nav;
        if (n.date === date) hasNav = true;
      }
      const v = Math.max(0, shares) * lastNav;
      total += v;
      if (hasNav) covered += v;
    }
    return { date, covered, total, ratio: total > 0 ? covered / total : 0 };
  });
}

/** 从最近往前找第一个「已结算」的净值日（默认覆盖 ≥99% 持仓市值） */
export function latestSettledDate(
  coverage: NavCoverage[],
  threshold = 0.99
): string | null {
  for (let i = coverage.length - 1; i >= 0; i--) {
    if (coverage[i].total > 0 && coverage[i].ratio >= threshold)
      return coverage[i].date;
  }
  return null;
}

/**
 * 合并两个净值源：补充源覆盖同日旧值，按日期去重并升序。
 * 写库前必须去重，否则批量 upsert 会撞
 * 「ON CONFLICT DO UPDATE cannot affect row a second time」。
 */
/**
 * 基金主页 HTML 里的「单位净值 (12-07)：1.3320」。
 * 这个页面不需要 Referer，作为 lsjz 的兜底；主页只给月日，跨年时按当前年推。
 */
export function parseLatestNavFromHtml(
  html: string,
  today: Date = new Date()
): NavPoint | null {
  const m = html.match(
    /单位净值[\s\S]{0,160}?\(\s*(\d{1,2})-(\d{1,2})\s*\)[\s\S]{0,80}?(\d+\.\d+)/
  );
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  const nav = Number(m[3]);
  if (!Number.isFinite(nav) || month < 1 || month > 12) return null;
  const year =
    month > today.getMonth() + 1 ? today.getFullYear() - 1 : today.getFullYear();
  return {
    date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    nav,
  };
}

export function mergeNavPoints(base: NavPoint[], extra: NavPoint[]): NavPoint[] {
  const byDate = new Map<string, NavPoint>();
  for (const p of base)
    if (p.date && Number.isFinite(p.nav)) byDate.set(p.date, p);
  for (const p of extra)
    if (p.date && Number.isFinite(p.nav)) byDate.set(p.date, p);
  return [...byDate.values()]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .slice(-400);
}

/**
 * 这个净值日是否「全部结算完成」：每只标的最新净值日都 ≥ 预期净值日。
 * 只有为真才允许写 nav_sync_last_expected，否则半齐状态会被 R3 锁死一整天。
 */
export function allNavsSettled(
  lastDates: (string | null)[],
  expected: string
): boolean {
  return (
    lastDates.length > 0 &&
    lastDates.every((d) => d !== null && d >= expected)
  );
}

/**
 * 收益行副标题里的「待结算」提示。
 * 周末净值不披露，那句「12-11 待结算（83%）」会整周末挂着，
 * 看着像程序卡住，其实是在等基金公司 —— 周末改成明确的休市说明。
 */
export function pnlPendingHint(
  settledAsOf: string,
  latestAsOf: string,
  latestRatio: number,
  now: Date = new Date()
): string {
  if (latestAsOf <= settledAsOf) return "";
  const dow = now.getDay();
  if (dow === 0 || dow === 6) return " · 周末休市，下一批净值待公布";
  return ` · ${latestAsOf.slice(5)} 待结算（${(latestRatio * 100).toFixed(0)}%）`;
}

export function benchmarkCumReturn(bench: ClosePoint[]): ValuePoint[] {
  if (bench.length === 0) return [];
  const base = bench[0].close;
  return bench.map((p) => ({ date: p.date, value: p.close / base - 1 }));
}

/** 基准区间年化：(1+区间收益)^(365/天数)-1，与组合 XIRR 可比 */
export function benchmarkPeriodAnnualized(
  bench: ClosePoint[],
  from: string,
  to: string
): number | null {
  const inRange = bench.filter((p) => p.date >= from && p.date <= to);
  if (inRange.length < 2) return null;
  const r = inRange[inRange.length - 1].close / inRange[0].close - 1;
  const days = (dateMs(inRange[inRange.length - 1].date) - dateMs(inRange[0].date)) / 86400000;
  if (days <= 0) return null;
  return Math.pow(1 + r, 365 / days) - 1;
}

// ---------- 资产配置趋势 ----------

export interface AllocPoint {
  date: string; // 月末日期
  cash: number;
  fund: number;
  stock: number;
  housing: number; // 公积金（housing_fund 类型账户余额，单列不并入现金）
  pending: number; // 钱已扣、份额未确认的在途申购，按成本计入净资产
}

function sharesHeldOn(trades: InvestmentTxn[], date: string): number {
  let s = 0;
  for (const t of trades) {
    if (t.date > date) break;
    if (t.type === "sell") s -= t.shares;
    else s += t.shares;
  }
  return Math.max(0, s);
}

function navAtOrBefore(navs: NavPoint[], date: string): number {
  let v = 0;
  for (const p of navs) {
    if (p.date <= date) v = p.nav;
    else break;
  }
  return v;
}

export function allocationTrend(
  monthEnds: string[],
  txns: Transaction[],
  trades: InvestmentTxn[],
  assets: Asset[],
  navsByAsset: Map<number, NavPoint[]>,
  accounts: Account[]
): AllocPoint[] {
  // 下面三个循环都用 `if (date > asOf) break` 提前退出，输入必须按日期升序。
  // 调用方（Dashboard / Review）直接传 listTransactions({}) 的结果，那是 DESC；
  // 不排序会让最新一条流水立刻 break，历史月末只剩期初余额，环比虚高。
  const byDate = (a: { date: string }, b: { date: string }) =>
    a.date.localeCompare(b.date);
  const txnsAsc = [...txns].sort(byDate);
  const tradesAsc = [...trades].sort(byDate);
  const navsAsc = new Map<number, NavPoint[]>();
  for (const [id, list] of navsByAsset) {
    navsAsc.set(id, [...list].sort(byDate));
  }

  const assetById = new Map(assets.map((a) => [a.id, a]));
  // 按账户类型分组：housing_fund 单算，其余并入活钱 cash
  const housingIds = new Set(
    accounts.filter((a) => a.type === "housing_fund").map((a) => a.id)
  );
  const isHousing = (id: number | null) => id != null && housingIds.has(id);
  const cashOpening = accounts
    .filter((a) => a.type !== "housing_fund")
    .reduce((s, a) => s + a.opening_balance, 0);
  const housingOpening = accounts
    .filter((a) => a.type === "housing_fund")
    .reduce((s, a) => s + a.opening_balance, 0);

  return monthEnds.map((date) => {
    let cash = cashOpening;
    let housing = housingOpening;
    for (const t of txnsAsc) {
      if (t.date > date) break;
      if (t.type === "income") {
        if (isHousing(t.account_id)) housing += t.amount;
        else cash += t.amount;
      } else if (t.type === "expense") {
        if (isHousing(t.account_id)) housing -= t.amount;
        else cash -= t.amount;
      } else if (t.type === "transfer") {
        // 跨账户类型转账：工资→公积金 等
        const fromH = isHousing(t.account_id);
        const toH = isHousing(t.to_account_id);
        if (fromH && !toH) {
          housing -= t.amount;
          cash += t.amount;
        } else if (!fromH && toH) {
          cash -= t.amount;
          housing += t.amount;
        }
        // 同类转账总量不变
      }
    }
    for (const t of tradesAsc) {
      if (t.date > date) break;
      // account_id 为空 = 期初建仓，不动现金
      if (t.account_id == null) continue;
      if (t.type === "buy") {
        if (isHousing(t.account_id)) housing -= t.amount;
        else cash -= t.amount;
      } else if (t.type === "sell") {
        if (isHousing(t.account_id)) housing += t.amount;
        else cash += t.amount;
      }
    }
    let fund = 0;
    let stock = 0;
    for (const [assetId, navs] of navsAsc) {
      const asset = assetById.get(assetId);
      if (!asset) continue;
      const assetTrades = tradesAsc.filter((t) => t.asset_id === assetId);
      const mv = sharesHeldOn(assetTrades, date) * navAtOrBefore(navs, date);
      if (asset.type === "fund") fund += mv;
      else stock += mv;
    }
    const pending = tradesAsc.reduce(
      (sum, t) => sum + (t.pending && t.date <= date ? t.amount : 0),
      0
    );
    return { date, cash, fund, stock, housing, pending };
  });
}

/** 最近 N 个月的月末日期序列（升序） */
export function lastMonthEnds(n: number): string[] {
  const out: string[] = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i + 1, 0);
    const s = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
      2,
      "0"
    )}-${String(d.getDate()).padStart(2, "0")}`;
    out.push(s);
  }
  return out;
}
