/**
 * AI 理财顾问的 agent 循环与工具层（2026-09-23 agent 化改造）。
 *
 * 架构：编排全部在 TS（数据层本来就在 TS，Rust 只当 HTTP 中转）。
 *   runAgentLoop(messages) → 调 ask_ai_agent（Rust 非流式中继）
 *     → 模型要查数：dispatchTool 本地执行（直查 SQLite），结果喂回
 *     → 模型不再查：返回终答文本
 *
 * DeepSeek 思考模式硬要求（官方文档，违反会 400）：
 *   带 tools 的多轮请求里，assistant 消息的 reasoning_content 必须原样回传；
 *   跨「用户轮」时只保留 content（reasoning_content 与工具子轮全部丢弃，
 *   上下文更小、也规避了回传规则）。
 *
 * 持久化：报告+追问 → ai_last_report.json（save_ai_report/load_ai_report）；
 * 跨报告记忆（结论+建议清单）→ ai_history.json（save_ai_history/load_ai_history）。
 */

import { invoke } from "@tauri-apps/api/core";
import { jsonrepair } from "jsonrepair";
import {
  categoryBreakdown,
  latestNav,
  listAccounts,
  listAssets,
  listInvestmentTxns,
  listNavSnapshots,
  listTransactions,
  monthlySeries,
} from "./db";
import { computeHolding, portfolioFlows, xirr } from "./analytics";
import {
  fetchFundPerformance,
  fetchFundProfile,
  fetchMarketQuote,
} from "./market";
import { webSearch } from "./webSearch";
import { addProfileFact } from "./aiProfile";
import { todayStr } from "./format";
import {
  ASSET_CATEGORY_LABEL,
  type Asset,
  type InvestmentTxn,
  type NavPoint,
} from "./types";

// ---------- 消息与 API 类型 ----------

export interface ToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  /** 仅工具链内回传（DeepSeek 思考模式要求）；跨用户轮不要带 */
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

interface ApiChoice {
  message?: {
    role?: string;
    content?: string | null;
    reasoning_content?: string;
    tool_calls?: ToolCall[];
  };
  finish_reason?: string;
}

interface ApiResponse {
  choices?: ApiChoice[];
  error?: { message?: string };
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ReportEnvelope {
  structured: boolean;
  content: unknown; // AdvisorContent（structured=true）或原始文本
  skill?: string;
  date?: string;
  chat?: ChatTurn[];
}

export interface HistoryEntry {
  date: string;
  /** 视角标签。2026-09-26 后 AI 不再从预设菜单取视角，此字段对老历史兼容保留、可空 */
  skill?: string;
  结论?: string;
  最该做的一件事?: string;
  建议?: { 优先级?: string; 行动?: string }[];
}

// ---------- 工具定义（发给模型的 JSON Schema） ----------

const TOOLS = [
  {
    type: "function",
    function: {
      name: "get_monthly_cashflow",
      description: "近 N 个月逐月收支：收入/支出/净储蓄。用于核对趋势、找异常月份。",
      parameters: {
        type: "object",
        properties: {
          months: { type: "number", description: "月数，默认 6，最多 24" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_category_spending",
      description:
        "指定月份的支出分类明细：每个分类的金额/笔数/占比。用于深挖某月某个分类。",
      parameters: {
        type: "object",
        properties: {
          month: { type: "string", description: "YYYY-MM，默认当月" },
          limit: { type: "number", description: "返回前 N 个分类，默认 8" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_transactions",
      description:
        "按月份/分类/类型筛选逐笔流水（日期/类型/分类/金额/账户/备注）。用于定位具体异常收支。备注是用户手写的用途说明，有就一定读——它往往比你从分类金额推断更准。",
      parameters: {
        type: "object",
        properties: {
          month: { type: "string", description: "YYYY-MM，缺省为全部月份" },
          category: { type: "string", description: "分类名（模糊匹配），可选" },
          type: {
            type: "string",
            enum: ["income", "expense", "transfer"],
            description: "缺省为全部类型",
          },
          limit: { type: "number", description: "最多返回条数，默认 20，最大 50" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_holding_detail",
      description:
        "按名称查单个基金/股票：份额/成本/市值/盈亏/XIRR + 逐笔交易。用于分析买卖点与持有节奏。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "标的名称（可部分匹配）" },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_accounts_overview",
      description: "各账户实时余额（微信/支付宝/银行卡/公积金等）。用于回答“钱都在哪”。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_portfolio_overview",
      description:
        "投资组合汇总：总市值/净投入/盈亏/XIRR + 各持仓市值占比。用于快速重核组合现状。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_fund_profile",
      description:
        "查基金档案：基金公司/基金经理/成立日期/资产规模/管理与托管费率/申购赎回费率/业绩基准/跟踪标的。用于给持有的基金做尽调（费率侵蚀、规模过小清盘风险、经理任职长短、名实是否相符）。仅支持基金。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "标的名称或代码（可部分匹配持有列表）" },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_fund_performance",
      description:
        "查基金近期表现（外部实时数据）：近1月/6月/1年/3年收益率、同类排名（第几/共几只）、五维能力评分（选证/收益/抗风险/稳定/规模）、现任经理（从业时长/能力分/任期收益 vs 同类平均）、数据截止日。用于回答「这只基金最近表现怎么样」「经理靠不靠谱」「同类里排第几」。仅支持基金。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "标的名称或代码（可部分匹配持有列表）" },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_market_quote",
      description:
        "查实时行情：最新价、涨跌、涨跌幅、行情时间。**不需要任何 API Key**。支持三类代码：① 指数 sh000300 沪深300、sh000001 上证指数、sz399006 创业板指、sh000688 科创50、sh000905 中证500；② 个股/场内 ETF，如 sh600519 贵州茅台、sh518880 黄金ETF；③ 外盘商品 hf_GC 纽约黄金（美元/盎司）、hf_SI 纽约白银、hf_CL 纽约原油。一次可传多个代码。用户问「黄金/原油现在多少钱」「还会跌吗」这类问题时，必须先用它拿到当前价，再谈判断。",
      parameters: {
        type: "object",
        properties: {
          codes: {
            type: "array",
            items: { type: "string" },
            description: "腾讯格式代码数组，默认 [\"sh000300\"]",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "联网搜索（新闻 / 宏观 / 政策 / 机构观点）。当用户问到这些，而本地数据和基金接口里都没有时，用它查。需要用户在设置里配置了搜索 API Key，否则返回「未配置」。**注意边界：它不可用只代表你查不到新闻和观点，不代表你没有实时数据**——行情（get_market_quote）和基金净值/表现（get_fund_performance、get_holding_detail）都不需要 Key，仍然能查。禁止用训练知识冒充实时信息，也禁止把「没有新闻源」说成「没有任何实时数据」。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索关键词，中文自然语句即可" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remember_fact",
      description:
        "把用户**亲口陈述的、跨会话长期有用**的个人事实或口径记进长期档案（下次开 app 还在）。例如「人情支出是转给父母补贴家用的」「我打算 55 岁退休」「房租每月 3500」。只在用户主动说出这类稳定信息时调用；不要记录：① 你能从数据库算出来的数字 ② 一次性的临时需求 ③ 你自己的推测。记之前先查一下长期档案里有没有重复。",
      parameters: {
        type: "object",
        properties: {
          fact: {
            type: "string",
            description:
              "一句话事实，第一人称视角、自带主语，例：『人情支出 = 每月转给父母补贴家用』",
          },
        },
        required: ["fact"],
      },
    },
  },
];

/** 工具名 → 状态条展示文案 */
const TOOL_STATUS: Record<string, string> = {
  get_monthly_cashflow: "逐月收支",
  get_category_spending: "分类支出明细",
  get_transactions: "逐笔流水",
  get_holding_detail: "标的交易明细",
  get_accounts_overview: "账户余额",
  get_portfolio_overview: "组合汇总",
  get_fund_profile: "基金档案",
  get_fund_performance: "基金表现",
  get_market_quote: "实时行情",
  web_search: "联网搜索",
  remember_fact: "记住这件事",
};

// ---------- 工具执行（直查本地 SQLite） ----------

const r2 = (n: number) => +n.toFixed(2);

const ACCOUNT_TYPE_LABEL: Record<string, string> = {
  wechat: "微信",
  alipay: "支付宝",
  bank: "银行卡",
  housing_fund: "公积金",
};

const TXN_TYPE_LABEL: Record<string, string> = {
  income: "收入",
  expense: "支出",
  transfer: "转账",
};

const TRADE_TYPE_LABEL: Record<string, string> = {
  buy: "申购",
  sell: "赎回",
  dividend: "红利再投",
};

type ToolArgs = Record<string, unknown>;

/**
 * 行为事实（前端确定性计算，AI 只解读不算数——追涨杀跌检测器）：
 * - 买点分位：每笔申购价在其之前 250 个净值点（≈1 年）区间中的位置，
 *   >70% 即「买在高位区」，是追涨的确定性证据
 * - 平均买入间隔天数：定投纪律 vs 情绪化操作的信号
 * - 持有天数（首笔买入→末笔交易）：已清仓且 <90 天即「拿不住」
 */
function computeBehaviorFacts(
  ts: InvestmentTxn[],
  navs: NavPoint[]
): Record<string, unknown> | null {
  const buys = ts.filter((t) => t.type === "buy" && !t.pending);
  if (buys.length === 0) return null;

  // 买点分位（需要足够净值历史才有意义）
  let points: { 日期: string; 价格: number; 金额: number; 分位百分比: number }[] =
    [];
  if (navs.length >= 10) {
    points = buys
      .map((b) => {
        const prior = navs.filter((n) => n.date <= b.date).slice(-250);
        if (prior.length < 10) return null;
        const hi = Math.max(...prior.map((n) => n.nav));
        const lo = Math.min(...prior.map((n) => n.nav));
        const pct = hi > lo ? (b.price - lo) / (hi - lo) : 0.5;
        return {
          日期: b.date,
          价格: b.price,
          金额: r2(b.amount),
          分位百分比: +(pct * 100).toFixed(0),
        };
      })
      .filter((p): p is NonNullable<typeof p> => p !== null);
  }
  const high = points.filter((p) => p.分位百分比 > 70);
  const highAmt = high.reduce((s, p) => s + p.金额, 0);
  const totalAmt = points.reduce((s, p) => s + p.金额, 0);

  // 平均买入间隔（定投节奏检测）
  const buyDates = buys.map((b) => b.date).sort();
  let avgGap: number | null = null;
  if (buyDates.length >= 2) {
    let gapSum = 0;
    for (let i = 1; i < buyDates.length; i++) {
      gapSum +=
        (new Date(buyDates[i]).getTime() -
          new Date(buyDates[i - 1]).getTime()) /
        86400000;
    }
    avgGap = +(gapSum / (buyDates.length - 1)).toFixed(1);
  }

  const allDates = ts.map((t) => t.date).sort();
  const firstBuy = buyDates[0] ?? null;
  const lastDate = allDates[allDates.length - 1] ?? null;
  const holdDays =
    firstBuy && lastDate
      ? Math.round(
          (new Date(lastDate).getTime() - new Date(firstBuy).getTime()) /
            86400000
        )
      : null;

  return {
    高位买入笔数: high.length,
    买入总笔数: points.length > 0 ? points.length : buys.length,
    高位买入金额占比百分比:
      totalAmt > 0 ? +((highAmt / totalAmt) * 100).toFixed(1) : null,
    买点分位:
      points.length > 0 ? points : "净值历史不足，无法计算买点分位",
    平均买入间隔天数: avgGap,
    首笔买入日: firstBuy,
    最近交易日: lastDate,
    持有天数: holdDays,
  };
}

/**
 * 按名称/代码模糊匹配持有列表里的标的。
 * 精确（名称或代码）优先，其次包含匹配；同名时先取基金。
 */
async function findAsset(
  q: string
): Promise<{ asset: Asset | null; assets: Asset[] }> {
  const assets = await listAssets();
  const lower = q.toLowerCase();
  const asset =
    assets.find((a) => a.name === q || a.code === q) ??
    assets.find(
      (a) => a.name.toLowerCase().includes(lower) || (a.code ?? "").includes(lower)
    );
  return { asset: asset ?? null, assets };
}

async function dispatchTool(name: string, args: ToolArgs): Promise<string> {
  const num = (v: unknown, d: number) =>
    typeof v === "number" && Number.isFinite(v) ? v : d;

  switch (name) {
    case "get_monthly_cashflow": {
      const n = Math.min(Math.max(1, num(args.months, 6)), 24);
      const rows = await monthlySeries(n);
      return JSON.stringify(
        rows.map((p) => ({
          月份: p.month,
          收入: r2(p.income),
          支出: r2(p.expense),
          净储蓄: r2(p.income - p.expense),
        }))
      );
    }

    case "get_category_spending": {
      const month =
        typeof args.month === "string" && /^\d{4}-\d{2}$/.test(args.month)
          ? args.month
          : todayStr().slice(0, 7);
      const limit = Math.min(Math.max(1, num(args.limit, 8)), 30);
      const rows = await categoryBreakdown(month);
      const total = rows.reduce((s, x) => s + x.value, 0);
      return JSON.stringify({
        月份: month,
        支出合计: r2(total),
        分类: rows.slice(0, limit).map((x) => ({
          分类: x.name,
          金额: r2(x.value),
          笔数: x.count,
          占比百分比: total > 0 ? +((x.value / total) * 100).toFixed(1) : 0,
        })),
      });
    }

    case "get_transactions": {
      const type =
        typeof args.type === "string" &&
        ["income", "expense", "transfer"].includes(args.type)
          ? (args.type as "income" | "expense" | "transfer")
          : "all";
      const month =
        typeof args.month === "string" && /^\d{4}-\d{2}$/.test(args.month)
          ? args.month
          : undefined;
      const limit = Math.min(Math.max(1, num(args.limit, 20)), 50);
      const cat =
        typeof args.category === "string" ? args.category.trim() : "";
      let rows = await listTransactions(month ? { month, type } : { type });
      if (cat) {
        rows = rows.filter((t) => (t.category_name ?? "").includes(cat));
      }
      rows = [...rows].sort((a, b) => b.date.localeCompare(a.date));
      const total = rows.length;
      return JSON.stringify({
        命中条数: total,
        返回条数: Math.min(total, limit),
        流水: rows.slice(0, limit).map((t) => ({
          日期: t.date,
          类型: TXN_TYPE_LABEL[t.type] ?? t.type,
          分类: t.category_name ?? "未分类",
          金额: r2(t.amount),
          账户: t.account_name ?? "—",
          // 备注为空时不输出这个键（JSON.stringify 会丢掉 undefined）
          备注: (t as { note?: string }).note?.trim() || undefined,
        })),
      });
    }

    case "get_holding_detail": {
      const q = typeof args.name === "string" ? args.name.trim() : "";
      if (!q) return JSON.stringify({ error: "缺少 name 参数" });
      const [assets, trades] = await Promise.all([
        listAssets(),
        listInvestmentTxns(),
      ]);
      const lower = q.toLowerCase();
      const exact = assets.find((a) => a.name === q);
      const fuzzy = assets.filter((a) =>
        a.name.toLowerCase().includes(lower)
      );
      const asset = exact ?? fuzzy[0];
      if (!asset) {
        return JSON.stringify({
          error: `未找到名称包含「${q}」的标的`,
          可选标的: assets.map((a) => a.name).slice(0, 20),
        });
      }
      const ts = trades.filter((t) => t.asset_id === asset.id);
      if (ts.length === 0) {
        return JSON.stringify({ error: `「${asset.name}」没有任何交易记录` });
      }
      const h = computeHolding(asset, ts);
      const nav = await latestNav(asset.id);
      const price = nav?.nav ?? ts[ts.length - 1].price;
      const mv = h.shares * price;
      const x = xirr(portfolioFlows(ts, todayStr(), mv));
      const navsAll = await listNavSnapshots(asset.id);
      return JSON.stringify({
        名称: asset.name,
        代码: asset.code,
        类型: asset.type === "fund" ? "基金" : "股票",
        风格: ASSET_CATEGORY_LABEL[asset.category] ?? asset.category,
        持有份额: +h.shares.toFixed(2),
        持有成本: r2(h.cost),
        最新价: price,
        当前市值: r2(mv),
        浮动盈亏: r2(mv - h.cost),
        已实现收益: r2(h.realized),
        XIRR年化百分比: x == null ? null : +(x * 100).toFixed(2),
        行为事实: computeBehaviorFacts(ts, navsAll),
        交易记录: [...ts]
          .sort((a, b) => b.date.localeCompare(a.date))
          .slice(0, 30)
          .map((t) => ({
            日期: t.date,
            类型: TRADE_TYPE_LABEL[t.type] ?? t.type,
            份额: t.shares,
            单价: t.price,
            金额: r2(t.amount),
            账户: t.account_name ?? "—",
          })),
      });
    }

    case "get_fund_profile": {
      const q = typeof args.name === "string" ? args.name.trim() : "";
      if (!q) return JSON.stringify({ error: "缺少 name 参数" });
      const assets = await listAssets();
      const lower = q.toLowerCase();
      // 优先精确匹配名称/代码，其次包含匹配；同名时先取基金
      const asset =
        assets.find((a) => a.name === q || a.code === q) ??
        assets.find(
          (a) =>
            a.name.toLowerCase().includes(lower) ||
            (a.code ?? "").includes(lower)
        );
      if (!asset) {
        return JSON.stringify({
          error: `未找到名称或代码包含「${q}」的标的`,
          可选标的: assets.map((a) => `${a.name}(${a.code})`).slice(0, 20),
        });
      }
      if (asset.type !== "fund") {
        return JSON.stringify({
          error: `「${asset.name}」是${asset.type === "stock" ? "股票" : asset.type}，无基金档案。可用 get_holding_detail 查其交易明细。`,
        });
      }
      try {
        const p = await fetchFundProfile(asset.code);
        if (!p) {
          return JSON.stringify({
            代码: asset.code,
            名称: asset.name,
            error:
              "未能抓取到基金档案（网络失败或天天基金未收录）。请基于已有持仓数据作答，不要编造费率与规模。",
          });
        }
        return JSON.stringify({ 名称: asset.name, 代码: asset.code, ...p });
      } catch (e) {
        return JSON.stringify({
          代码: asset.code,
          名称: asset.name,
          error: `抓取基金档案失败: ${String(e)}。请基于已有持仓数据作答，不要编造费率与规模。`,
        });
      }
    }

    case "get_fund_performance": {
      const q = typeof args.name === "string" ? args.name.trim() : "";
      if (!q) return JSON.stringify({ error: "缺少 name 参数" });
      const { asset, assets } = await findAsset(q);
      if (!asset) {
        return JSON.stringify({
          error: `未找到名称或代码包含「${q}」的标的`,
          可选标的: assets.map((a) => `${a.name}(${a.code})`).slice(0, 20),
        });
      }
      if (asset.type !== "fund") {
        return JSON.stringify({
          error: `「${asset.name}」是${asset.type === "stock" ? "股票" : asset.type}，没有基金表现数据。可用 get_market_quote 查行情，或 get_holding_detail 查你的交易明细。`,
        });
      }
      try {
        const p = await fetchFundPerformance(asset.code);
        if (!p) {
          return JSON.stringify({
            代码: asset.code,
            名称: asset.name,
            error:
              "未能抓取到基金表现数据（网络失败或数据源未收录）。请基于本地持仓净值作答，不要编造收益率与排名。",
          });
        }
        return JSON.stringify({
          名称: asset.name,
          代码: asset.code,
          ...p,
          提醒: p.数据截止日
            ? `数据截止 ${p.数据截止日}，引用时请带上这个时间点`
            : undefined,
        });
      } catch (e) {
        return JSON.stringify({
          代码: asset.code,
          名称: asset.name,
          error: `抓取基金表现失败: ${String(e)}。请基于本地持仓净值作答，不要编造收益率与排名。`,
        });
      }
    }

    case "get_market_quote": {
      // 允许不传（默认沪深300），也接受逗号分隔的字符串（模型偶尔会这么传）
      const raw = args.codes;
      let codes: string[] = [];
      if (Array.isArray(raw)) codes = raw.map(String);
      else if (typeof raw === "string" && raw.trim()) codes = raw.split(/[,，\s]+/);
      if (codes.length === 0) codes = ["sh000300"];
      codes = codes.map((c) => c.trim().toLowerCase()).filter(Boolean).slice(0, 10);
      try {
        const quotes = await fetchMarketQuote(codes);
        if (quotes.length === 0) {
          return JSON.stringify({
            error:
              "行情接口未返回数据（网络失败或代码不被支持）。可用代码：sh000300 沪深300、sh000001 上证指数、sz399006 创业板指、sh000688 科创50、sh000905 中证500、sh518880 黄金ETF、hf_GC 纽约黄金、hf_SI 纽约白银、hf_CL 纽约原油。**不要凭印象回答涨跌**——明确告诉用户你没查到。",
          });
        }
        return JSON.stringify({
          行情时间: quotes[0]?.时间,
          数据: quotes,
        });
      } catch (e) {
        return JSON.stringify({ error: `查询行情失败: ${String(e)}。不要凭印象回答大盘涨跌，明确告诉用户你没查到。` });
      }
    }

    case "web_search": {
      const q = typeof args.query === "string" ? args.query.trim() : "";
      if (!q) return JSON.stringify({ error: "缺少 query 参数" });
      const out = await webSearch(q);
      if (!out.ok) return JSON.stringify({ error: out.error });
      return JSON.stringify({
        搜索词: q,
        综合答案: out.answer,
        结果: (out.results ?? []).map((r) => ({
          标题: r.title,
          链接: r.url,
          摘要: r.snippet,
        })),
        提醒:
          "以上来自联网搜索的结果摘要。引用时给数字也要给来源链接；搜索结果可能过时或不准确，关键结论要提醒用户自行核实。",
      });
    }

    case "remember_fact": {
      const fact = typeof args.fact === "string" ? args.fact.trim() : "";
      if (!fact) return JSON.stringify({ error: "缺少 fact 参数" });
      const { facts, added } = await addProfileFact(fact, "ai");
      return JSON.stringify(
        added
          ? {
              ok: true,
              已记住: fact,
              档案总条数: facts.length,
              提醒:
                "在回复里用一句话说「记下了：…」，然后继续回答正题，不要长篇解释这个功能。",
            }
          : {
              ok: true,
              已存在: true,
              档案总条数: facts.length,
              提醒: "这条之前就记过了，不用再向用户重复声明。",
            }
      );
    }

    case "get_accounts_overview": {
      const accounts = await listAccounts();
      return JSON.stringify(
        accounts.map((a) => ({
          名称: a.name,
          类型: ACCOUNT_TYPE_LABEL[a.type] ?? a.type,
          余额: r2(a.balance),
        }))
      );
    }

    case "get_portfolio_overview": {
      const [assets, trades] = await Promise.all([
        listAssets(),
        listInvestmentTxns(),
      ]);
      const used = assets.filter((a) =>
        trades.some((t) => t.asset_id === a.id)
      );
      const holdings = [];
      let totalMV = 0;
      for (const a of used) {
        const ts = trades.filter((t) => t.asset_id === a.id);
        const h = computeHolding(a, ts);
        const nav = await latestNav(a.id);
        const price = nav?.nav ?? ts[ts.length - 1].price;
        const mv = h.shares * price;
        totalMV += mv;
        holdings.push({
          名称: a.name,
          市值: r2(mv),
          盈亏: r2(mv - h.cost + h.realized),
          是否清仓: h.shares === 0,
        });
      }
      const netInvested = trades.reduce(
        (s, t) =>
          s +
          (t.type === "buy" ? t.amount : t.type === "sell" ? -t.amount : 0),
        0
      );
      const x = xirr(portfolioFlows(trades, todayStr(), totalMV));
      return JSON.stringify({
        总市值: r2(totalMV),
        净投入: r2(netInvested),
        累计盈亏: r2(totalMV - netInvested),
        XIRR年化百分比: x == null ? null : +(x * 100).toFixed(2),
        持仓: holdings
          .sort((a, b) => b.市值 - a.市值)
          .map((h) => ({
            ...h,
            占比百分比: totalMV > 0 ? +((h.市值 / totalMV) * 100).toFixed(1) : 0,
          })),
      });
    }

    default:
      return JSON.stringify({ error: `未知工具: ${name}` });
  }
}

// ---------- agent 循环 ----------

/** 单个用户轮里允许的最大工具调用轮数（防失控）。
 *  注：一轮里模型可以并行发起多次调用，所以实际能查到的工具数远大于 12；
 *  提高到 12 是为了容纳「基金体检/行为诊断」这种逐持仓尽调的视角。 */
const MAX_TOOL_TURNS = 12;

export interface AgentTurnResult {
  /** 终答文本（报告模式是 JSON 字符串，追问模式是自然语言） */
  reply: string;
  /** 本轮实际发生的工具调用（供状态条/调试） */
  toolTrace: string[];
}

/**
 * 跑一轮 agent 循环：发消息 → 模型要查数就本地执行并喂回 → 直到模型给出终答。
 * messages 传入完整历史（含 system）；工具子轮不会污染返回值——
 * 跨用户轮的持久化上下文由调用方自己维护（只留 user/assistant content）。
 */
export async function runAgentLoop(
  messages: AgentMessage[],
  onStatus?: (status: string) => void
): Promise<AgentTurnResult> {
  const history: AgentMessage[] = [...messages];
  const toolTrace: string[] = [];

  for (let turn = 0; ; turn++) {
    onStatus?.(turn === 0 ? "正在思考…" : "汇总查到的数据，继续分析…");
    const resp = await invoke<ApiResponse>("ask_ai_agent", {
      messages: JSON.stringify(history),
      tools: JSON.stringify(TOOLS),
    });
    if (resp.error?.message) throw new Error(resp.error.message);
    const choice = resp.choices?.[0];
    const msg = choice?.message;
    if (!msg) throw new Error("模型返回格式异常（无 choices）");

    const calls = msg.tool_calls ?? [];
    const content = msg.content ?? "";

    // 空内容护栏（2026-09-04 事故的教训，agent 模式同样适用）：
    // 推理模型思考烧光额度时 finish_reason=length、正文与工具调用都没有。
    if (!content.trim() && calls.length === 0) {
      const fr = choice?.finish_reason ?? "未知";
      const hint =
        fr === "length"
          ? "输出额度被思考阶段耗尽（推理模型特性），正文没写出来。"
          : fr === "content_filter"
          ? "内容被服务商安全策略拦截。"
          : "模型没有生成任何内容。";
      throw new Error(
        `模型未返回内容（结束原因：${fr}）。${hint}请在设置里换一个模型重试。`
      );
    }

    if (calls.length === 0) {
      return { reply: content, toolTrace };
    }
    if (turn >= MAX_TOOL_TURNS) {
      throw new Error(
        `工具调用超过 ${MAX_TOOL_TURNS} 轮仍未给出结论，已中止。请重试。`
      );
    }

    // DeepSeek 思考模式硬要求：工具链内的 assistant 消息必须回传 reasoning_content
    history.push({
      role: "assistant",
      content,
      tool_calls: calls,
      reasoning_content: msg.reasoning_content,
    });

    // 提前提示正在查什么，避免并发期间状态条长时间不变
    for (const call of calls) {
      const label = TOOL_STATUS[call.function.name] ?? call.function.name;
      onStatus?.(`正在查看：${label}…`);
    }
    const results: Record<string, string> = {};
    // 同一轮的多次调用并发执行（基金档案是网络请求，串行会成倍拖慢），
    // 但 tool 消息的写入顺序必须与 tool_calls 顺序严格一致。
    await Promise.all(
      calls.map(async (call) => {
        const label = TOOL_STATUS[call.function.name] ?? call.function.name;
        toolTrace.push(label);
        let result: string;
        try {
          const args = JSON.parse(call.function.arguments || "{}") as ToolArgs;
          result = await dispatchTool(call.function.name, args);
        } catch (e) {
          result = JSON.stringify({ error: String(e) });
        }
        results[call.id] = result;
      })
    );
    // 按原顺序落进 history（DeepSeek 要求 tool 消息与 tool_calls 一一对应）
    for (const call of calls) {
      const label = TOOL_STATUS[call.function.name] ?? call.function.name;
      onStatus?.(`已获取：${label}`);
      history.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content: results[call.id] ?? JSON.stringify({ error: "工具未返回结果" }),
      });
    }
  }
}

// ---------- JSON 提取（Rust extract_json 的 TS 移植） ----------

/**
 * 从 LLM 输出里提取 JSON 对象。
 * 兼容三种情况：裸 JSON、```json 代码块包裹、JSON 前后带散文。失败返回 null。
 */
export function extractJson(text: string): Record<string, unknown> | null {
  let t = text.trim();
  if (t.startsWith("```")) {
    t = t
      .replace(/^```(?:json)?/, "")
      .replace(/```\s*$/, "")
      .trim();
  }
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(s) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        return v as Record<string, unknown>;
      }
    } catch {
      /* 严格解析失败 → 走下面的修复 */
    }
    // 模型特别爱在中文里嵌未转义的英文双引号，例如：
    //   "说明": "实质是"躲"在债券里避开了下跌"  ← 非法 JSON，直接 parse 必炸
    // jsonrepair 能把这类残次品修回来（2026-10-17 用真实失败样本验证过）。
    try {
      const v = JSON.parse(jsonrepair(s)) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        return v as Record<string, unknown>;
      }
    } catch {
      /* 修不了就返回 null，前端回退到 Markdown */
    }
    return null;
  };
  const direct = tryParse(t);
  if (direct) return direct;
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start >= 0 && end > start) return tryParse(t.slice(start, end + 1));
  return null;
}

// ---------- 持久化封装 ----------

export async function saveReport(env: ReportEnvelope): Promise<void> {
  await invoke("save_ai_report", { envelope: env });
}

export async function loadReport(): Promise<ReportEnvelope | null> {
  const v = await invoke<ReportEnvelope | null>("load_ai_report");
  return v ?? null;
}

export async function loadHistory(): Promise<HistoryEntry[]> {
  const v = await invoke<HistoryEntry[]>("load_ai_history");
  return Array.isArray(v) ? v : [];
}

/** 追加一条复盘记忆（结论+建议清单），只保留最近 12 条 */
export async function appendHistory(entry: HistoryEntry): Promise<void> {
  const list = await loadHistory();
  list.push(entry);
  await invoke("save_ai_history", { payload: list.slice(-12) });
}

/**
 * 把最近一次复盘记忆拼进 user 消息（注入到摘要之前）。
 * 没有历史时返回空串。
 */
export function buildMemoryBlock(history: HistoryEntry[]): string {
  const last = history[history.length - 1];
  if (!last) return "";
  const advice = (last.建议 ?? [])
    .map((a, i) => `${i + 1}. ${a.行动 ?? ""}（优先级${a.优先级 ?? "中"}）`)
    .filter((s) => s.trim().length > 3)
    .join("\n");
  const oneThing = last.最该做的一件事
    ? `最该做的一件事：${last.最该做的一件事}\n`
    : "";
    // 老历史的 skill 可能为 undefined（2026-09-26 起不再有视角），标题里就不带后面的点
    const title = last.skill
      ? `【上次复盘 · ${last.date} · ${last.skill}】\n`
      : `【上次复盘 · ${last.date}】\n`;
    return (
      title +
      `结论：${last.结论 ?? "（无记录）"}\n` +
    oneThing +
    (advice ? `当时的建议：\n${advice}\n` : "") +
    "请先用本次数据评估这些建议的执行情况（做到/没做到/部分做到），把评估融入诊断或建议，再产出新报告。\n\n"
  );
}
