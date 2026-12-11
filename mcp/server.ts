import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  accountTotals,
  buildPortfolioValuation,
  recentActiveMonthSums,
  round2,
} from "../src/lib/financeSemantics.ts";
import type {
  Account,
  Asset,
  ClosePoint,
  InvestmentTxn,
  NavPoint,
  Transaction,
} from "../src/lib/types.ts";

const DB_PATH =
  process.env.MIRRORFIN_DB ??
  path.join(process.env.USERPROFILE ?? homedir(), "MirrorFin", "mirrorfin.db");
const DATA_DIR = path.dirname(DB_PATH);

if (!existsSync(DB_PATH)) {
  throw new Error(`MirrorFin 账本不存在：${DB_PATH}`);
}

function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function monthStr(): string {
  return todayStr().slice(0, 7);
}

function openReadonlyDb(): DatabaseSync {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  db.exec("PRAGMA query_only = ON");
  const required: Record<string, string[]> = {
    accounts: ["opening_balance"],
    investment_transactions: ["pending"],
    assets: ["category", "category_manual"],
  };
  for (const [table, cols] of Object.entries(required)) {
    const found = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    const missing = cols.filter((c) => !found.some((r) => r.name === c));
    // assets 的 category_manual 属于 App 的轻量迁移列；缺少时只读 MCP 不代写。
    if (missing.length > 0) {
      db.close();
      throw new Error(
        `账本 schema 过旧（${table} 缺少 ${missing.join("/")}）。请先启动一次 MirrorFin，让它完成初始化。`
      );
    }
  }
  return db;
}

interface FinanceData {
  asOf: string;
  accounts: Account[];
  assets: Asset[];
  txns: Transaction[];
  trades: InvestmentTxn[];
  navsByAsset: Map<number, NavPoint[]>;
  benchmarks: ClosePoint[];
}

function withSnapshot<T>(read: (db: DatabaseSync) => T): T {
  const db = openReadonlyDb();
  db.exec("BEGIN");
  try {
    const result = read(db);
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally {
    db.close();
  }
}

function loadFinanceData(): FinanceData {
  return withSnapshot((db) => {
    const asOf = todayStr();
    const accounts = db
      .prepare(
        `SELECT a.id, a.name, a.type, a.opening_balance,
                ROUND(a.opening_balance + COALESCE(s1.v, 0) + COALESCE(s2.v, 0) + COALESCE(s3.v, 0), 2) AS balance
         FROM accounts a
         LEFT JOIN (
           SELECT account_id,
                  SUM(CASE type WHEN 'income' THEN amount ELSE -amount END) AS v
           FROM transactions GROUP BY account_id
         ) s1 ON s1.account_id = a.id
         LEFT JOIN (
           SELECT to_account_id, ROUND(SUM(amount), 2) AS v
           FROM transactions WHERE type = 'transfer' GROUP BY to_account_id
         ) s2 ON s2.to_account_id = a.id
         LEFT JOIN (
           SELECT account_id,
                  SUM(CASE type WHEN 'buy' THEN -amount WHEN 'sell' THEN amount ELSE 0 END) AS v
           FROM investment_transactions WHERE account_id IS NOT NULL GROUP BY account_id
         ) s3 ON s3.account_id = a.id
         ORDER BY a.id`
      )
      .all() as unknown as Account[];
    const assets = db
      .prepare(
        "SELECT id, code, name, type, category, last_used FROM assets ORDER BY id"
      )
      .all() as unknown as Asset[];
    const txns = db
      .prepare(
        `SELECT t.*, a.name AS account_name, c.name AS category_name,
                ta.name AS to_account_name
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN categories c ON c.id = t.category_id
         LEFT JOIN accounts ta ON ta.id = t.to_account_id
         ORDER BY t.date ASC, t.id ASC`
      )
      .all() as unknown as Transaction[];
    const trades = db
      .prepare(
        `SELECT it.*, a.name AS asset_name, a.code AS asset_code,
                a.type AS asset_type, acc.name AS account_name
         FROM investment_transactions it
         JOIN assets a ON a.id = it.asset_id
         LEFT JOIN accounts acc ON acc.id = it.account_id
         ORDER BY it.date ASC, it.id ASC`
      )
      .all() as unknown as InvestmentTxn[];
    const navRows = db
      .prepare(
        "SELECT asset_id, date, nav FROM nav_snapshots ORDER BY asset_id, date ASC"
      )
      .all() as unknown as (NavPoint & { asset_id: number })[];
    const navsByAsset = new Map<number, NavPoint[]>();
    for (const row of navRows) {
      const list = navsByAsset.get(row.asset_id) ?? [];
      list.push({ date: row.date, nav: row.nav });
      navsByAsset.set(row.asset_id, list);
    }
    const benchmarks = db
      .prepare(
        "SELECT date, close FROM benchmarks WHERE code = ? ORDER BY date ASC"
      )
      .all("sh000300") as unknown as ClosePoint[];
    return { asOf, accounts, assets, txns, trades, navsByAsset, benchmarks };
  });
}

function money(n: number | null): number | null {
  return n == null ? null : round2(n);
}

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function toolError(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

const server = new McpServer({
  name: "mirrorfin-finance-readonly",
  version: "1.0.0",
});

server.registerTool(
  "get_financial_snapshot",
  {
    description:
      "获取 MirrorFin 当前只读财务快照：净资产、退休资产、账户、持仓估值、在途资金、月均收支和数据缺口。",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  async () => {
    try {
      const data = loadFinanceData();
      const valuation = buildPortfolioValuation(
        data.assets,
        data.trades,
        data.navsByAsset,
        data.asOf
      );
      const totals = accountTotals(data.accounts);
      const monthRows = recentActiveMonthSums(data.txns, 12);
      const n = Math.max(monthRows.length, 1);
      const avgIncome = round2(monthRows.reduce((s, m) => s + m.income, 0) / n);
      const avgExpense = round2(monthRows.reduce((s, m) => s + m.expense, 0) / n);
      return jsonResult({
        数据时点: data.asOf,
        口径: {
          在途申购: "按成本计入净资产与组合期末价值，不计份额、不制造浮亏",
          公积金: "计入家庭净资产；默认排除在退休资产测算之外",
          缺失净值: "标记为无法估值，不回退买入价或 0 元；相关 XIRR 不计算",
          月均收支: "此前最近 12 个有任意流水的完整月份，排除当前月",
        },
        账户: data.accounts.map((a) => ({
          id: a.id,
          名称: a.name,
          类型: a.type,
          余额: money(a.balance),
        })),
        资产: {
          现金: totals.cash,
          公积金: totals.housing,
          已确认投资市值: valuation.confirmedValue,
          在途申购: valuation.pendingValue,
          投资与在途已知小计: valuation.endValue,
          家庭净资产: money(totals.cash + totals.housing + valuation.endValue),
          退休测算资产: money(totals.cash + valuation.endValue),
          累计收益已知小计: valuation.totalPnl,
          组合XIRR: valuation.portfolioXirr,
          未估值持仓: valuation.unvalued.map((h) => ({
            名称: h.asset.name,
            代码: h.asset.code,
            份额: h.shares,
          })),
        },
        月均: {
          样本月数: monthRows.length,
          起止: monthRows.length
            ? `${monthRows[0].month} 至 ${monthRows[monthRows.length - 1].month}`
            : null,
          月均收入: avgIncome,
          月均支出: avgExpense,
          月均净储蓄: money(avgIncome - avgExpense),
          储蓄率: avgIncome > 0 ? (avgIncome - avgExpense) / avgIncome : null,
          月度序列: monthRows,
        },
        数据提示:
          valuation.unvalued.length > 0
            ? `有 ${valuation.unvalued.length} 个持仓缺少可用净值，所有总额均为已知小计。`
            : "所有在持仓均有可用净值。",
      });
    } catch (e) {
      return toolError(e);
    }
  }
);

server.registerTool(
  "get_cashflow",
  {
    description: "获取指定月份收支、分类结构及最近完整月份收支序列。",
    inputSchema: {
      month: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe("YYYY-MM，默认当前月"),
      months: z.number().int().min(1).max(24).optional().describe("历史月份数，默认 12"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  async ({ month, months }) => {
    try {
      const data = loadFinanceData();
      const target = month ?? monthStr();
      const rows = data.txns.filter((t) => t.date.slice(0, 7) === target);
      const expenses = rows.filter((t) => t.type === "expense");
      const categoryMap = new Map<
        string,
        { 分类: string; 金额: number; 笔数: number }
      >();
      for (const t of expenses) {
        const key = t.category_name ?? "未分类";
        const item = categoryMap.get(key) ?? { 分类: key, 金额: 0, 笔数: 0 };
        item.金额 += t.amount;
        item.笔数 += 1;
        categoryMap.set(key, item);
      }
      const totalExpense = round2(expenses.reduce((s, t) => s + t.amount, 0));
      const activeDays = new Set(expenses.map((t) => t.date)).size;
      return jsonResult({
        月份: target,
        收入: money(rows.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0)),
        支出: totalExpense,
        净储蓄: money(
          rows.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0) -
            totalExpense
        ),
        有支出天数: activeDays,
        支出分类: [...categoryMap.values()]
          .map((c) => ({
            ...c,
            金额: money(c.金额),
            占比: totalExpense > 0 ? c.金额 / totalExpense : 0,
          }))
          .sort((a, b) => (b.金额 ?? 0) - (a.金额 ?? 0)),
        历史完整月份: recentActiveMonthSums(data.txns, months ?? 12),
        备注: "当前月仍在进行中时不混入长期月均；投资申购与账户转账不算日常支出。",
      });
    } catch (e) {
      return toolError(e);
    }
  }
);

server.registerTool(
  "get_transactions",
  {
    description: "按月份、类型或分类查询逐笔流水，包含完整备注。只读。",
    inputSchema: {
      month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      type: z.enum(["income", "expense", "transfer", "all"]).optional(),
      category: z.string().max(50).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  async ({ month, type, category, limit }) => {
    try {
      const data = loadFinanceData();
      const targetType = type ?? "all";
      let rows = data.txns.filter((t) => {
        if (month && t.date.slice(0, 7) !== month) return false;
        if (targetType !== "all" && t.type !== targetType) return false;
        if (category && !(t.category_name ?? "未分类").includes(category)) return false;
        return true;
      });
      const hitCount = rows.length;
      const cap = limit ?? 50;
      rows = rows.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id).slice(0, cap);
      return jsonResult({
        命中数: hitCount,
        返回数: rows.length,
        流水: rows.map((t) => ({
          id: t.id,
          日期: t.date,
          类型: t.type,
          金额: money(t.amount),
          账户: t.account_name,
          目标账户: t.to_account_name ?? null,
          分类: t.category_name ?? "未分类",
          备注: t.note,
        })),
      });
    } catch (e) {
      return toolError(e);
    }
  }
);

server.registerTool(
  "get_holdings",
  {
    description: "获取当前持仓估值、净值日期、在途申购和逐笔投资交易。",
    inputSchema: {
      includeTrades: z.boolean().optional().describe("是否附带每个标的的交易记录，默认 true"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  async ({ includeTrades }) => {
    try {
      const data = loadFinanceData();
      const valuation = buildPortfolioValuation(
        data.assets,
        data.trades,
        data.navsByAsset,
        data.asOf
      );
      const withTrades = includeTrades ?? true;
      return jsonResult({
        数据时点: data.asOf,
        已确认市值: valuation.confirmedValue,
        在途申购: valuation.pendingValue,
        投资与在途期末价值: valuation.endValue,
        组合XIRR: valuation.portfolioXirr,
        持仓: valuation.holdings.map((h) => ({
          名称: h.asset.name,
          代码: h.asset.code,
          类型: h.asset.type,
          风格: h.asset.category,
          份额: h.shares,
          成本: money(h.cost),
          已实现收益: money(h.realized),
          最新净值: h.nav,
          净值日期: h.navDate,
          市值: money(h.marketValue),
          在途金额: h.pendingValue,
          ...(withTrades
            ? {
                交易: data.trades
                  .filter((t) => t.asset_id === h.asset.id)
                  .slice(-50)
                  .map((t) => ({
                    日期: t.date,
                    类型: t.type,
                    金额: money(t.amount),
                    份额: t.shares,
                    成交价: t.price,
                    待确认: !!t.pending,
                    现金账户: t.account_name ?? null,
                  })),
              }
            : {}),
        })),
        未估值标的: valuation.unvalued.map((h) => h.asset.name),
      });
    } catch (e) {
      return toolError(e);
    }
  }
);

server.registerTool(
  "get_legacy_ai_memory",
  {
    description: "只读获取旧 MirrorFin AI 的历史建议、长期画像和最近报告，用于一次性迁移。",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  async () => {
    try {
      const files = ["ai_history.json", "ai_profile.json", "ai_last_report.json"];
      const result: Record<string, unknown> = {};
      for (const name of files) {
        const full = path.join(DATA_DIR, name);
        if (!existsSync(full)) {
          result[name] = null;
          continue;
        }
        try {
          result[name] = JSON.parse(readFileSync(full, "utf8"));
        } catch {
          result[name] = { 解析失败: true, 原始内容: readFileSync(full, "utf8") };
        }
      }
      return jsonResult(result);
    } catch (e) {
      return toolError(e);
    }
  }
);

server.registerTool(
  "get_benchmark",
  {
    description: "读取本机已保存的基准行情序列，默认沪深300。",
    inputSchema: {
      code: z.string().max(20).optional(),
      limit: z.number().int().min(10).max(2000).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  async ({ code, limit }) => {
    try {
      const rows = withSnapshot((db) =>
        db
          .prepare(
            "SELECT date, close FROM benchmarks WHERE code = ? ORDER BY date ASC LIMIT ?"
          )
          .all(code ?? "sh000300", limit ?? 500) as unknown as ClosePoint[]
      );
      return jsonResult({ 代码: code ?? "sh000300", 点数: rows.length, 序列: rows });
    } catch (e) {
      return toolError(e);
    }
  }
);

await server.connect(new StdioServerTransport());
