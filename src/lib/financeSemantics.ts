import { computeHolding, portfolioFlows, xirr } from "./analytics";
import type {
  Account,
  Asset,
  InvestmentTxn,
  MonthPoint,
  NavPoint,
  Transaction,
} from "./types";

/** WorkBuddy 与 App 共用的财务口径；只处理 plain data，不依赖 Tauri。 */
export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export function latestNavOnOrBefore(
  navs: NavPoint[],
  asOf: string
): NavPoint | null {
  let found: NavPoint | null = null;
  for (const nav of navs) {
    if (nav.date > asOf) break;
    found = nav;
  }
  return found;
}

export function pendingAmount(
  trades: InvestmentTxn[],
  asOf?: string
): number {
  return round2(
    trades.reduce(
      (sum, t) =>
        sum + (t.pending && (!asOf || t.date <= asOf) ? t.amount : 0),
      0
    )
  );
}

/**
 * 最近 N 个有任意流水的完整月份：排除当前月，转账-only 月份也计入。
 * 返回升序序列，调用方必须展示实际起止月份，不能笼统称作“近一年”。
 */
export function recentActiveMonthSums(
  txns: Transaction[],
  limit = 12,
  reference = new Date()
): MonthPoint[] {
  const current = `${reference.getFullYear()}-${String(
    reference.getMonth() + 1
  ).padStart(2, "0")}`;
  const byMonth = new Map<string, MonthPoint>();
  for (const t of txns) {
    const month = t.date.slice(0, 7);
    if (month >= current) continue;
    const row = byMonth.get(month) ?? { month, income: 0, expense: 0 };
    if (t.type === "income") row.income += t.amount;
    else if (t.type === "expense") row.expense += t.amount;
    byMonth.set(month, row);
  }
  return [...byMonth.values()]
    .sort((a, b) => b.month.localeCompare(a.month))
    .slice(0, limit)
    .reverse()
    .map((m) => ({
      month: m.month,
      income: round2(m.income),
      expense: round2(m.expense),
    }));
}

export interface ValuedHolding {
  asset: Asset;
  shares: number;
  cost: number;
  realized: number;
  nav: number | null;
  navDate: string | null;
  /** null = 持有份额但从未取得可用净值；不能按买入价或 0 元冒充。 */
  marketValue: number | null;
  pendingValue: number;
}

export interface PortfolioValuation {
  asOf: string;
  holdings: ValuedHolding[];
  confirmedValue: number;
  pendingValue: number;
  /** 已确认市值 + 在途成本；存在未估值持仓时只是已知小计。 */
  endValue: number;
  unvalued: ValuedHolding[];
  netInvested: number;
  totalPnl: number;
  portfolioXirr: number | null;
}

export function buildPortfolioValuation(
  assets: Asset[],
  trades: InvestmentTxn[],
  navsByAsset: Map<number, NavPoint[]>,
  asOf: string
): PortfolioValuation {
  const holdings = assets.map((asset) => {
    const assetTrades = trades.filter((t) => t.asset_id === asset.id);
    const h = computeHolding(asset, assetTrades);
    const nav = latestNavOnOrBefore(navsByAsset.get(asset.id) ?? [], asOf);
    return {
      asset,
      shares: h.shares,
      cost: h.cost,
      realized: h.realized,
      nav: nav?.nav ?? null,
      navDate: nav?.date ?? null,
      marketValue:
        h.shares === 0 ? 0 : nav ? h.shares * nav.nav : null,
      pendingValue: pendingAmount(assetTrades, asOf),
    };
  });
  const confirmedValue = round2(
    holdings.reduce((sum, h) => sum + (h.marketValue ?? 0), 0)
  );
  const pendingValue = round2(
    holdings.reduce((sum, h) => sum + h.pendingValue, 0)
  );
  const endValue = round2(confirmedValue + pendingValue);
  const unvalued = holdings.filter(
    (h) => h.shares > 0 && h.marketValue === null
  );
  const netInvested = round2(
    trades.reduce(
      (sum, t) =>
        sum +
        (t.date <= asOf && t.type === "buy"
          ? t.amount
          : t.date <= asOf && t.type === "sell"
            ? -t.amount
            : 0),
      0
    )
  );
  const scopedTrades = trades.filter((t) => t.date <= asOf);
  return {
    asOf,
    holdings,
    confirmedValue,
    pendingValue,
    endValue,
    unvalued,
    netInvested,
    totalPnl: round2(endValue - netInvested),
    // 有持仓无法估值时，不用不完整的期末价值计算一个看似精确的 XIRR。
    portfolioXirr:
      scopedTrades.length > 0 && unvalued.length === 0
        ? xirr(portfolioFlows(scopedTrades, asOf, endValue))
        : null,
  };
}

export function accountTotals(accounts: Account[]): {
  cash: number;
  housing: number;
} {
  return {
    cash: round2(
      accounts
        .filter((a) => a.type !== "housing_fund")
        .reduce((sum, a) => sum + a.balance, 0)
    ),
    housing: round2(
      accounts
        .filter((a) => a.type === "housing_fund")
        .reduce((sum, a) => sum + a.balance, 0)
    ),
  };
}
