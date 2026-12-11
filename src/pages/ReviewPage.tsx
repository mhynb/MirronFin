import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import Chart from "../components/Chart";
import AdvisorReport, { type AdvisorContent } from "../components/AdvisorReport";
import Markdown from "../components/Markdown";
import { SEARCH_PROVIDERS } from "../lib/webSearch";
import {
  addProfileFact,
  buildProfileBlock,
  loadProfile,
  removeProfileFact,
  type ProfileFact,
} from "../lib/aiProfile";
import SYSTEM_PROMPT from "../prompts/advisor_system_prompt.md?raw";
import {
  appendHistory,
  buildMemoryBlock,
  extractJson,
  loadHistory,
  loadReport,
  runAgentLoop,
  saveReport,
  type AgentMessage,
  type ChatTurn,
} from "../lib/aiAgent";
import {
  allocationTrend,
  benchmarkCumReturn,
  benchmarkPeriodAnnualized,
  buildAssetValueSeries,
  computeHolding,
  flowAdjustedCumReturn,
  lastMonthEnds,
  maxDrawdown,
  mergeSeries,
  periodXirr,
  type ValuePoint,
} from "../lib/analytics";
import {
  listAccounts,
  listAssets,
  listBenchmark,
  listInvestmentTxns,
  listNavSnapshots,
  listTransactions,
} from "../lib/db";
import {
  accountTotals,
  buildPortfolioValuation,
  recentActiveMonthSums,
} from "../lib/financeSemantics";
import { fmtMoney, fmtPct, todayStr } from "../lib/format";
import { BENCHMARK_CSI300 } from "../lib/market";
import { IconGear, IconSparkle } from "../components/Icons";
import {
  type Account,
  type Asset,
  type AssetCategory,
  ASSET_CATEGORY_LABEL,
  type CheckItem,
  type CheckStatus,
  type InvestmentTxn,
  type NavPoint,
  type Transaction,
} from "../lib/types";

interface Range {
  from: string;
  to: string;
}

const PRESETS: { key: string; label: string; months: number | null }[] = [
  { key: "all", label: "全部", months: null },
  { key: "1m", label: "近1月", months: 1 },
  { key: "3m", label: "近3月", months: 3 },
  { key: "6m", label: "近6月", months: 6 },
  { key: "1y", label: "近1年", months: 12 },
];

function shiftMonths(months: number): string {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

export default function ReviewPage() {
  const [trades, setTrades] = useState<InvestmentTxn[]>([]);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [txns, setTxns] = useState<Transaction[]>([]);
  const [navsByAsset, setNavsByAsset] = useState<Map<number, NavPoint[]>>(
    new Map()
  );
  const [bench, setBench] = useState<{ date: string; close: number }[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [preset, setPreset] = useState("all");
  const [range, setRange] = useState<Range | null>(null);

  const load = useCallback(async () => {
    const [assetsAll, tradesAll, txnsAll, benchAll, accountsAll] =
      await Promise.all([
        listAssets(),
        listInvestmentTxns(),
        listTransactions({}),
        listBenchmark(BENCHMARK_CSI300),
        listAccounts(),
      ]);
    const used = assetsAll.filter((a) =>
      tradesAll.some((t) => t.asset_id === a.id)
    );
    const navs = new Map<number, NavPoint[]>();
    for (const a of used) {
      navs.set(a.id, await listNavSnapshots(a.id));
    }
    setAssets(used);
    setTrades(tradesAll);
    setTxns(txnsAll);
    setNavsByAsset(navs);
    setBench(benchAll);
    setAccounts(accountsAll);
    setLoaded(true);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // 组合每日市值序列（全区间）
  const series = useMemo<ValuePoint[]>(() => {
    const perAsset = assets.map((a) =>
      buildAssetValueSeries(
        trades.filter((t) => t.asset_id === a.id),
        navsByAsset.get(a.id) ?? []
      )
    );
    return mergeSeries(perAsset);
  }, [assets, trades, navsByAsset]);

  const firstDate = series[0]?.date ?? null;
  const lastDate = series[series.length - 1]?.date ?? todayStr();
  const effRange: Range | null = series.length
    ? range ?? { from: firstDate!, to: lastDate }
    : null;

  const ranged = useMemo(() => {
    if (!effRange) return { s: [] as ValuePoint[], b: [] as typeof bench };
    return {
      s: series.filter(
        (p) => p.date >= effRange.from && p.date <= effRange.to
      ),
      b: bench.filter((p) => p.date >= effRange.from && p.date <= effRange.to),
    };
  }, [series, bench, effRange]);

  // 当前估值统一走共享口径：在途按成本计入，缺净值不回退买入价或 0 元。
  const currentValuation = useMemo(
    () => buildPortfolioValuation(assets, trades, navsByAsset, todayStr()),
    [assets, trades, navsByAsset]
  );
  const totalMV = currentValuation.endValue;
  const costSum = useMemo(
    () =>
      assets.reduce(
        (sum, a) =>
          sum +
          computeHolding(
            a,
            trades.filter((t) => t.asset_id === a.id)
          ).cost,
        0
      ),
    [assets, trades]
  );
  const netInvested = currentValuation.netInvested;
  const totalPnl = currentValuation.totalPnl;
  const portfolioXirr = currentValuation.portfolioXirr;
  const dd = useMemo(() => maxDrawdown(ranged.s), [ranged.s]);
  const periodPf = useMemo(
    () =>
      effRange
        ? periodXirr(series, trades, effRange.from, effRange.to)
        : null,
    [series, trades, effRange]
  );
  const periodBench = useMemo(
    () =>
      effRange
        ? benchmarkPeriodAnnualized(bench, effRange.from, effRange.to)
        : null,
    [bench, effRange]
  );

  // 全量区间指标——专门喂给 AI（决策：AI 始终看全量，不随页面区间选择器变化）。
  // 页面 stat-grid/图表仍用上面的 range 依赖版本（periodPf/dd 等）。
  const fullPeriodPf = useMemo(
    () => (firstDate ? periodXirr(series, trades, firstDate, lastDate) : null),
    [series, trades, firstDate, lastDate]
  );
  const fullPeriodBench = useMemo(
    () =>
      firstDate ? benchmarkPeriodAnnualized(bench, firstDate, lastDate) : null,
    [bench, firstDate, lastDate]
  );
  const fullDd = useMemo(() => maxDrawdown(series), [series]);

  const pfCurve = useMemo(() => {
    const full = flowAdjustedCumReturn(series, trades);
    const inRange = full.filter(
      (p) => effRange && p.date >= effRange.from && p.date <= effRange.to
    );
    const base = inRange[0]?.value ?? 0;
    return inRange.map((p) => [p.date, +((p.value - base) * 100).toFixed(2)]);
  }, [series, trades, effRange]);

  const benchCurve = useMemo(() => {
    const full = benchmarkCumReturn(ranged.b);
    return full.map((p) => [p.date, +(p.value * 100).toFixed(2)]);
  }, [ranged.b]);

  const compareOption = {
    tooltip: {
      trigger: "axis",
      valueFormatter: (v: unknown) => `${Number(v).toFixed(2)}%`,
    },
    legend: { bottom: 0 },
    grid: { left: 8, right: 8, top: 20, bottom: 44, containLabel: true },
    xAxis: { type: "time" },
    yAxis: { type: "value", axisLabel: { formatter: "{value}%" } },
    series: [
      {
        name: "我的组合",
        type: "line",
        data: pfCurve,
        showSymbol: false,
        lineStyle: { width: 2, color: "#007AFF" },
        itemStyle: { color: "#007AFF" },
      },
      {
        name: "沪深300",
        type: "line",
        data: benchCurve,
        showSymbol: false,
        lineStyle: { width: 1.5, color: "#8E8E93" },
        itemStyle: { color: "#8E8E93" },
      },
    ],
  };

  const alloc = useMemo(
    () =>
      txns.length || trades.length || accounts.length
        ? allocationTrend(
            lastMonthEnds(12),
            txns,
            trades,
            assets,
            navsByAsset,
            accounts
          )
        : [],
    [txns, trades, assets, navsByAsset, accounts]
  );

  const allocOption = {
    tooltip: {
      trigger: "axis",
      valueFormatter: (v: unknown) => "¥" + fmtMoney(Number(v)),
    },
    legend: { bottom: 0 },
    grid: { left: 8, right: 8, top: 20, bottom: 44, containLabel: true },
    xAxis: {
      type: "category",
      data: alloc.map((p) => p.date.slice(0, 7)),
    },
    yAxis: { type: "value" },
    series: [
      {
        name: "现金",
        type: "line",
        stack: "total",
        areaStyle: { opacity: 0.3 },
        showSymbol: false,
        lineStyle: { width: 1.5 },
        itemStyle: { color: "#8E8E93" },
        data: alloc.map((p) => +p.cash.toFixed(2)),
      },
      {
        name: "基金",
        type: "line",
        stack: "total",
        areaStyle: { opacity: 0.3 },
        showSymbol: false,
        lineStyle: { width: 1.5 },
        itemStyle: { color: "#007AFF" },
        data: alloc.map((p) => +p.fund.toFixed(2)),
      },
      {
        name: "股票",
        type: "line",
        stack: "total",
        areaStyle: { opacity: 0.3 },
        showSymbol: false,
        lineStyle: { width: 1.5 },
        itemStyle: { color: "#FF9500" },
        data: alloc.map((p) => +p.stock.toFixed(2)),
      },
      {
        name: "在途",
        type: "line",
        stack: "total",
        areaStyle: { opacity: 0.3 },
        showSymbol: false,
        lineStyle: { width: 1.5 },
        itemStyle: { color: "#8E8E93" },
        data: alloc.map((p) => +p.pending.toFixed(2)),
      },
      {
        name: "公积金",
        type: "line",
        stack: "total",
        areaStyle: { opacity: 0.3 },
        showSymbol: false,
        lineStyle: { width: 1.5 },
        itemStyle: { color: "#34C759" },
        data: alloc.map((p) => +p.housing.toFixed(2)),
      },
    ],
  };

  // ---------- AI 复盘：体检事实与配置结构（前端确定性计算，AI 只负责解读） ----------

  const advisorFacts = useMemo(() => {
    // 六档投资组合占比 + 已实现收益
    const catMV: Partial<Record<AssetCategory, number>> = {};
    let realized = 0;
    for (const h of currentValuation.holdings) {
      realized += h.realized;
      const mv = h.marketValue ?? 0;
      catMV[h.asset.category] = (catMV[h.asset.category] ?? 0) + mv;
    }
    const investMV = (Object.values(catMV) as number[]).reduce(
      (s, x) => s + x,
      0
    );
    const pctOf = (mv: number) => (investMV > 0 ? mv / investMV : 0);

    const offense = pctOf((catMV.stock ?? 0) + (catMV.qdii ?? 0));
    const defense = pctOf((catMV.bond ?? 0) + (catMV.money ?? 0));
    const commodity = pctOf(catMV.commodity ?? 0);
    const holdingList = currentValuation.holdings.map((h) => ({
      name: h.asset.name,
      mv: h.marketValue ?? 0,
    }));
    const top1 = [...holdingList].sort((x, y) => y.mv - x.mv)[0] ?? null;
    const top1Pct = investMV > 0 && top1 ? top1.mv / investMV : 0;

    // 最近 12 个有任意流水的完整月份；当前月只做节奏，不进入月均。
    const monthRows = recentActiveMonthSums(txns, 12);
    const n = Math.max(monthRows.length, 1);
    const avgIncome = monthRows.reduce((s, m) => s + m.income, 0) / n;
    const avgExpense = monthRows.reduce((s, m) => s + m.expense, 0) / n;
    const avgSaving = avgIncome - avgExpense;
    const savingRate = avgIncome > 0 ? avgSaving / avgIncome : null;

    // 活钱（非公积金账户余额）
    const cashBalance = accountTotals(accounts).cash;
    const cashMonths = avgExpense > 0 ? cashBalance / avgExpense : null;

    // 退休进度
    const totalAssets = totalMV + cashBalance;
    const monthlyPassive =
      portfolioXirr != null ? (portfolioXirr * totalAssets) / 12 : null;
    const targetCapital =
      portfolioXirr != null && portfolioXirr > 0 && avgExpense > 0
        ? (avgExpense * 12) / portfolioXirr
        : null;
    const gap = targetCapital != null ? targetCapital - totalAssets : null;
    const yearsToGo =
      gap != null && gap > 0 && avgSaving > 0 ? gap / avgSaving / 12 : null;

    const mk = (
      label: string,
      status: CheckStatus,
      value: string,
      range: string,
      detail: string
    ): CheckItem => ({ 项目: label, 状态: status, 当前值: value, 参考区间: range, 说明: detail });

    const checks: CheckItem[] = [
      mk(
        "进攻仓占比（股票指数+QDII）",
        offense < 0.2 ? "偏低" : offense > 0.6 ? "偏高" : "达标",
        fmtPct(offense),
        "20%-60%",
        "进攻仓决定组合弹性，过高波动大、过低难跑赢通胀"
      ),
      mk(
        "防守垫占比（债券固收+货币）",
        defense < 0.2 ? "偏低" : defense > 0.7 ? "偏高" : "达标",
        fmtPct(defense),
        "20%-70%",
        "防守垫用于回撤时稳心态、留弹药"
      ),
      mk(
        "商品占比（黄金等）",
        commodity > 0.2 ? "偏高" : "达标",
        fmtPct(commodity),
        "0%-20%",
        "商品是对冲配置，不宜过重"
      ),
      mk(
        "单标的集中度",
        top1Pct > 0.4 ? "偏高" : "达标",
        fmtPct(top1Pct),
        "≤40%",
        top1 ? `最大持仓为「${top1.name}」` : "暂无持仓"
      ),
      mk(
        "活钱覆盖月数",
        cashMonths == null ? "偏低" : cashMonths < 3 ? "偏低" : cashMonths > 12 ? "偏高" : "达标",
        cashMonths == null ? "—" : `${cashMonths.toFixed(1)} 个月`,
        "3-12 个月",
        "按月均支出计算，覆盖突发用款避免低位割肉"
      ),
    ];
    if (savingRate != null) {
      checks.push(
        mk(
          "储蓄率",
          savingRate < 0.2 ? "偏低" : "达标",
          fmtPct(savingRate),
          "≥20%（刚工作可放宽）",
          "储蓄率是退休进度提升最快的变量"
        )
      );
    }

    return {
      catMV,
      investMV,
      offense,
      defense,
      commodity,
      top1,
      top1Pct,
      avgIncome,
      avgExpense,
      avgSaving,
      savingRate,
      cashBalance,
      cashMonths,
      monthlyPassive,
      targetCapital,
      gap,
      yearsToGo,
      realized,
      monthRows,
      checks,
    };
  }, [currentValuation, txns, accounts, portfolioXirr, totalMV]);

  // ---------- 消费侧洞察（AI 摘要专用，纯前端从全量流水算） ----------
  // 此前 AI 只看得到「月均支出」一个总数，关于消费的建议必然是空话。
  // 这里补齐分类结构、环比、节奏，AI 才说得出生动具体的洞察
  // （如「人情 2 笔吃掉 67%，餐饮 57 笔只占 7%」）。
  const spendInsights = useMemo(() => {
    const now = new Date();
    const mk = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const curMonth = mk(now);
    const monthsBack = (n: number) => mk(new Date(now.getFullYear(), now.getMonth() - n, 1));
    const mkey = (d: string) => d.slice(0, 7);

    const expTxns = txns.filter((t) => t.type === "expense");

    // 近 3 个月（含当月）支出分类，按金额降序取前 8
    const since3 = monthsBack(2);
    const catMap = new Map<string, { amt: number; count: number }>();
    let spend3 = 0;
    for (const t of expTxns) {
      if (mkey(t.date) < since3) continue;
      const key = t.category_name ?? "未分类";
      const cur = catMap.get(key) ?? { amt: 0, count: 0 };
      cur.amt += t.amount;
      cur.count += 1;
      catMap.set(key, cur);
      spend3 += t.amount;
    }
    const topCats = [...catMap.entries()]
      .map(([分类, v]) => ({
        分类,
        金额: +v.amt.toFixed(2),
        占比百分比: spend3 > 0 ? +((v.amt / spend3) * 100).toFixed(1) : 0,
        笔数: v.count,
        月均: +(v.amt / 3).toFixed(2),
        单笔均值: +(v.amt / v.count).toFixed(2),
      }))
      .sort((a, b) => b.金额 - a.金额)
      .slice(0, 8);

    // 近 6 个月收支序列（含储蓄率）
    // 关键：跳过「收入=0 且 支出=0」的未记账月份——混进来会把月均收入严重拉低，
    // AI 会误以为用户那几个月真的零收入
    const monthly: {
      月份: string;
      收入: number;
      支出: number;
      净储蓄: number;
      储蓄率百分比: number | null;
      是否完整月: boolean;
    }[] = [];
    for (let i = 5; i >= 0; i--) {
      const m = monthsBack(i);
      const inc = txns
        .filter((t) => t.type === "income" && mkey(t.date) === m)
        .reduce((s, t) => s + t.amount, 0);
      const exp = txns
        .filter((t) => t.type === "expense" && mkey(t.date) === m)
        .reduce((s, t) => s + t.amount, 0);
      if (inc === 0 && exp === 0) continue; // 未记账的月份不进序列
      const net = inc - exp;
      monthly.push({
        月份: m,
        收入: +inc.toFixed(2),
        支出: +exp.toFixed(2),
        净储蓄: +net.toFixed(2),
        储蓄率百分比: inc > 0 ? +((net / inc) * 100).toFixed(1) : null,
        是否完整月: i > 0, // i=0 即当月，仍在进行中
      });
    }

    // 当月支出节奏
    const curTxns = expTxns.filter((t) => mkey(t.date) === curMonth);
    const curTotal = curTxns.reduce((s, t) => s + t.amount, 0);
    const activeDays = new Set(curTxns.map((t) => t.date)).size;
    const elapsed = now.getDate();
    const byDay = new Map<string, number>();
    for (const t of curTxns) byDay.set(t.date, (byDay.get(t.date) ?? 0) + t.amount);
    let peak = 0;
    let peakDate: string | null = null;
    for (const [d, v] of byDay)
      if (v > peak) {
        peak = v;
        peakDate = d;
      }

    // 支出环比（当月 vs 上月）
    // 保护：当月仍在进行中时，已过不足 5 天就不给环比——
    // 9 月 4 天 vs 8 月整月会算出 -98.8%，技术上没错但严重误导
    const cur = monthly[monthly.length - 1];
    const prev = monthly[monthly.length - 2];
    const comparable = !!cur && !!prev && (cur.是否完整月 || elapsed >= 5);
    const momPct =
      comparable && prev!.支出 > 0
        ? +(((cur!.支出 - prev!.支出) / prev!.支出) * 100).toFixed(1)
        : null;

    // 储蓄率趋势：后半段均值 vs 前半段均值
    const valid = monthly.filter((m) => m.储蓄率百分比 !== null);
    let trend = "数据不足";
    if (valid.length >= 4) {
      const half = Math.floor(valid.length / 2);
      const avg = (arr: typeof valid) =>
        arr.reduce((s, m) => s + (m.储蓄率百分比 ?? 0), 0) / arr.length;
      const diff = avg(valid.slice(-half)) - avg(valid.slice(0, half));
      trend = diff > 3 ? "改善" : diff < -3 ? "恶化" : "稳定";
    }

    // 近 3 月最大单笔（不含备注，保护隐私）
    let maxOne: { 分类: string; 金额: number; 日期: string } | null = null;
    for (const t of expTxns) {
      if (mkey(t.date) < since3) continue;
      if (!maxOne || t.amount > maxOne.金额) {
        maxOne = {
          分类: t.category_name ?? "未分类",
          金额: +t.amount.toFixed(2),
          日期: t.date,
        };
      }
    }

    return {
      topCats,
      monthly,
      curMonth,
      curTotal: +curTotal.toFixed(2),
      activeDays,
      elapsed,
      peak: +peak.toFixed(2),
      peakDate,
      momPct,
      trend,
      maxOne,
      spend3: +spend3.toFixed(2),
    };
  }, [txns]);

  // ---------- AI 理财顾问 ----------
  const [aiReady, setAiReady] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [cfg, setCfg] = useState({
    base_url: "https://api.deepseek.com/v1",
    api_key: "",
    model: "deepseek-chat",
    web_search_provider: "",
    web_search_api_key: "",
  });
  // 联网搜索是否真的可用。DeepSeek 内置搜索复用 LLM 的 Key，不需要额外的搜索 Key，
  // 所以不能用「web_search_api_key 是否为空」一刀切判断（否则 deepseek 永远显示未开启）。
  const searchReady =
    cfg.web_search_provider === "deepseek"
      ? !!cfg.api_key.trim()
      : !!(cfg.web_search_provider && cfg.web_search_api_key.trim());

  // 长期档案（AI 记得的事）。用户手写或 AI 通过 remember_fact 记录，
  // 每次复盘/追问都会随 user 消息注入，所以必须放在组件状态里跟着走。
  const [profile, setProfile] = useState<ProfileFact[]>([]);
  const [newFact, setNewFact] = useState("");
  const profileBlock = buildProfileBlock(profile);
  const [report, setReport] = useState<{
    structured: boolean;
    content: AdvisorContent | string;
  } | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  /** agent 状态条文案（"正在查看：分类支出明细…"） */
  const [aiStatus, setAiStatus] = useState("");
  /** 追问对话（随报告持久化，重开可续聊） */
  const [chat, setChat] = useState<ChatTurn[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  /** 报告的原始文本（追问时重建模型上下文用；结构化报告是其 JSON 字符串） */
  const [reportRaw, setReportRaw] = useState("");

  // 构造发给 AI 的结构化摘要（只发指标+配置+持仓概览，不含逐笔流水）
  const buildSummary = useCallback((): string => {
    // 「持有天数」口径修复：单看 < 90 天会全判噪音，让 AI 无话可说。
    // 把"首次买入日距今"改成「[90天观察期]内观察 vs 已过观察期」——
    // 前者 AI 转去看配置意图/集中度，后者 AI 就能正常用 XIRR 评价。
    // 同时把「观察期摘要」放在顶层，让 AI 看到全局而不是一个个标各自算。
    const NEW_HOLD_DAYS = 90;
    const nowMs = Date.now();
    const holdings = currentValuation.holdings
      .map((v) => {
        const assetTrades = trades.filter((t) => t.asset_id === v.asset.id);
        const mv = v.marketValue;
        const pnl = mv == null ? null : mv - v.cost + v.realized;
        const pct = mv != null && totalMV > 0 ? (mv / totalMV) * 100 : 0;
        const firstBuy = assetTrades.find((t) => t.type === "buy")?.date ?? null;
        const holdDays = firstBuy
          ? Math.max(
              1,
              Math.round((nowMs - new Date(firstBuy).getTime()) / 86400000)
            )
          : null;
        return {
          名称: v.asset.name,
          类型: v.asset.type === "fund" ? "基金" : "股票",
          风格: ASSET_CATEGORY_LABEL[v.asset.category] ?? v.asset.category,
          占比百分比: +pct.toFixed(1),
          市值: mv == null ? null : +mv.toFixed(2),
          净值日期: v.navDate,
          成本: +v.cost.toFixed(2),
          大致盈亏: pnl == null ? null : +pnl.toFixed(2),
          收益率百分比:
            pnl != null && v.cost > 0 ? +((pnl / v.cost) * 100).toFixed(2) : null,
          持有天数: holdDays,
          是否新仓: holdDays != null && holdDays < NEW_HOLD_DAYS,
          首次买入日: firstBuy,
        };
      })
      .filter((h) => h.市值 == null || h.市值 > 0);
    const holdDaysList = holdings
      .map((h) => h.持有天数)
      .filter((d): d is number => d !== null);
    const maxHoldDays = holdDaysList.length ? Math.max(...holdDaysList) : 0;
    const minHoldDays = holdDaysList.length ? Math.min(...holdDaysList) : 0;
    const allNew = holdings.length > 0 && holdDaysList.every((d) => d < NEW_HOLD_DAYS);

    const buyTrades = trades.filter((t) => t.type === "buy" && !t.pending);
    const sellTrades = trades.filter((t) => t.type === "sell");
    const buyMonths = new Set(buyTrades.map((t) => t.date.slice(0, 7)));
    const lastOpDate = trades.length
      ? trades.reduce((m, t) => (t.date > m ? t.date : m), trades[0].date)
      : null;
    const last = alloc.length ? alloc[alloc.length - 1] : null;
    const f = advisorFacts;
    const catPct = (mv: number) =>
      f.investMV > 0 ? +((mv / f.investMV) * 100).toFixed(1) : 0;
    const summary = {
      指标: {
        XIRR年化收益率百分比:
          portfolioXirr == null ? null : +(portfolioXirr * 100).toFixed(2),
        当前投资与在途价值已知小计: +totalMV.toFixed(2),
        在途申购金额: currentValuation.pendingValue,
        未估值持仓数: currentValuation.unvalued.length,
        累计收益已知小计: +totalPnl.toFixed(2),
        最大回撤百分比: fullDd ? +(fullDd.pct * 100).toFixed(2) : null,
        区间年化组合百分比:
          fullPeriodPf == null ? null : +(fullPeriodPf * 100).toFixed(2),
        区间年化沪深300百分比:
          fullPeriodBench == null ? null : +(fullPeriodBench * 100).toFixed(2),
        超额组合减沪深300百分比:
          fullPeriodPf != null && fullPeriodBench != null
            ? +((fullPeriodPf - fullPeriodBench) * 100).toFixed(2)
            : null,
      },
      资产配置结构: {
        活钱: +f.cashBalance.toFixed(2),
        公积金: +accounts
          .filter((a) => a.type === "housing_fund")
          .reduce((s, a) => s + a.balance, 0)
          .toFixed(2),
        投资组合已确认市值: +f.investMV.toFixed(2),
        在途申购金额: currentValuation.pendingValue,
        六档占已确认投资组合百分比: {
          货币: catPct(f.catMV.money ?? 0),
          债券固收: catPct(f.catMV.bond ?? 0),
          混合: catPct(f.catMV.mixed ?? 0),
          股票指数: catPct(f.catMV.stock ?? 0),
          QDII海外: catPct(f.catMV.qdii ?? 0),
          商品: catPct(f.catMV.commodity ?? 0),
        },
      },
      体检: f.checks,
      储蓄与退休: {
        月均口径: "最近12个有任意流水的完整月份，排除当前月",
        月均样本月数: f.monthRows.length,
        月均样本起止: f.monthRows.length
          ? `${f.monthRows[0].month} 至 ${f.monthRows[f.monthRows.length - 1].month}`
          : null,
        退休资产是否包含公积金: false,
        月均收入: +f.avgIncome.toFixed(2),
        月均支出: +f.avgExpense.toFixed(2),
        月均净储蓄: +f.avgSaving.toFixed(2),
        储蓄率百分比: f.savingRate == null ? null : +(f.savingRate * 100).toFixed(1),
        月被动收入估算:
          f.monthlyPassive == null ? null : +f.monthlyPassive.toFixed(2),
        退休目标本金: f.targetCapital == null ? null : +f.targetCapital.toFixed(2),
        退休资产缺口: f.gap == null ? null : +f.gap.toFixed(2),
        按当前储蓄预计年数:
          f.yearsToGo == null ? null : +f.yearsToGo.toFixed(1),
      },
      消费与支出: {
        近3月支出合计: spendInsights.spend3,
        近3月支出分类: spendInsights.topCats,
        当月: {
          月份: spendInsights.curMonth,
          支出合计: spendInsights.curTotal,
          已过天数: spendInsights.elapsed,
          有支出天数: spendInsights.activeDays,
          日均支出:
            spendInsights.elapsed > 0
              ? +(spendInsights.curTotal / spendInsights.elapsed).toFixed(2)
              : 0,
          单日峰值金额: spendInsights.peak,
          单日峰值日期: spendInsights.peakDate,
        },
        近6月月度收支: spendInsights.monthly,
        当月支出环比百分比: spendInsights.momPct,
        储蓄率趋势: spendInsights.trend,
        近3月最大单笔支出: spendInsights.maxOne,
      },
      资产配置最近月末: last
        ? {
            现金: +last.cash.toFixed(2),
            基金: +last.fund.toFixed(2),
            股票: +last.stock.toFixed(2),
            在途: +last.pending.toFixed(2),
            公积金: +last.housing.toFixed(2),
          }
        : null,
      配置近12月变化: alloc.map((p) => ({
        月份: p.date.slice(0, 7),
        现金: +p.cash.toFixed(2),
        基金: +p.fund.toFixed(2),
        股票: +p.stock.toFixed(2),
        在途: +p.pending.toFixed(2),
      })),
      持仓概览: holdings,
      持仓观察期: holdings.length
        ? {
            最长持有天数: maxHoldDays,
            最短持有天数: minHoldDays,
            是否全部处于新仓期: allNew,
            新仓数: holdings.filter((h) => h.是否新仓).length,
            总持仓数: holdings.length,
            说明: allNew
              ? "全部持仓都还在 90 天观察期内，收益率波动基本是噪音；评价侧重配置意图、集中度、交易节奏，收益数据作为参考。"
              : "部分持仓已过观察期，可正常用收益率评价选品能力。",
          }
        : null,
      交易行为: {
        买入次数: buyTrades.length,
        卖出次数: sellTrades.length,
        最近操作日: lastOpDate,
        定期买入迹象: buyMonths.size >= 3,
        已实现收益: +f.realized.toFixed(2),
        浮动盈亏: +(totalPnl - f.realized).toFixed(2),
      },
    };
    return JSON.stringify(summary, null, 2);
  }, [currentValuation, trades, totalMV, portfolioXirr, totalPnl, fullDd, fullPeriodPf, fullPeriodBench, alloc, accounts, advisorFacts, spendInsights]);

  /** 拼 user 消息底座：记忆区块 + 摘要 + 双模式说明（报告 JSON / 追问自然语言）。
   *  视角参数已于 2026-09-26 移除——焦点由 AI 自己从数据里锁定，不由用户选。 */
  const buildBaseUserMsg = useCallback(
    (memory: string): string =>
      memory +
      profileBlock +
      "以下是这位 MirrorFin 用户的复盘数据摘要：\n" +
      "- 生成复盘报告时：先锁定本次 2-3 个焦点再深挖，输出 JSON；\n" +
      "- 之后的追问：用自然语言简洁回答，可继续调用工具查数据。\n\n" +
      buildSummary(),
    [buildSummary, profileBlock]
  );

  const runAnalysis = useCallback(async () => {
    if (aiLoading) return;
    setAiError(null);
    setReport(null);
    setChat([]);
    setAiLoading(true);
    setAiStatus("正在思考…");
    try {
      // 记忆注入：上次报告的结论+建议清单 → AI 先评估执行情况再产出新报告
      const history = await loadHistory();
      const userMsg = buildBaseUserMsg(buildMemoryBlock(history));
      const { reply } = await runAgentLoop(
        [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userMsg },
        ],
        setAiStatus
      );
      const parsed = extractJson(reply);
      const env: { structured: boolean; content: AdvisorContent | string } =
        parsed
          ? {
              structured: true,
              content: parsed as unknown as AdvisorContent,
            }
          : { structured: false, content: reply };
      setReport(env);
      setReportRaw(reply);
      const date = todayStr();
      await saveReport({ ...env, date, chat: [] });
      // 结构化报告才进记忆（纯文本降级说明解析失败，不值得当记忆）
      if (parsed) {
        const c = parsed as unknown as AdvisorContent;
        await appendHistory({
          date,
          结论: c.结论?.一句话,
          最该做的一件事: c.最该做的一件事?.行动,
          建议: (c.建议 ?? []).map((a) => ({
            优先级: a.优先级,
            行动: a.行动,
          })),
        });
      }
    } catch (e) {
      const msg = typeof e === "string" ? e : String(e);
      if (msg === "__CONFIG_ERROR__") {
        setAiError("尚未配置 API Key，请先在设置中填写。");
        setShowSettings(true);
      } else {
        setAiError(msg);
      }
    } finally {
      setAiLoading(false);
      setAiStatus("");
      // AI 可能刚通过 remember_fact 写过档案，刷一次状态
      loadProfile().then(setProfile).catch(() => {});
    }
  }, [aiLoading, buildBaseUserMsg]);

  /** 追问的模型上下文：system + 摘要底座 + 报告原文 + 对话。摘要是现算的——数据始终新鲜 */
  const buildChatContext = useCallback(
    (turns: ChatTurn[]): AgentMessage[] => {
      const msgs: AgentMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildBaseUserMsg("") },
      ];
      if (reportRaw) msgs.push({ role: "assistant", content: reportRaw });
      for (const t of turns) msgs.push({ role: t.role, content: t.content });
      return msgs;
    },
    [buildBaseUserMsg, reportRaw]
  );

  /**
   * 发一条追问。传 preset 时用预设问句（点「还可以问」气泡），
   * 不传则取输入框内容——气泡点击时输入框还是空的，必须支持外部传入。
   */
  const sendChat = useCallback(
    async (preset?: string) => {
    const q = (preset ?? chatInput).trim();
    if (!q || chatLoading || aiLoading || !report) return;
    setChatLoading(true);
    setAiStatus("正在思考…");
    const next: ChatTurn[] = [...chat, { role: "user", content: q }];
    setChat(next);
    setChatInput("");
    try {
      const { reply } = await runAgentLoop(
        buildChatContext(next),
        setAiStatus
      );
      const finalChat: ChatTurn[] = [
        ...next,
        { role: "assistant", content: reply },
      ];
      setChat(finalChat);
      await saveReport({
        structured: report.structured,
        content: report.content,
        date: todayStr(),
        chat: finalChat,
      });
    } catch (e) {
      const msg = typeof e === "string" ? e : String(e);
      setChat([
        ...next,
        { role: "assistant", content: `出错了：${msg}` },
      ]);
    } finally {
      setChatLoading(false);
      setAiStatus("");
      // 追问里 AI 可能记下了新事实，刷新档案
      loadProfile().then(setProfile).catch(() => {});
    }
    },
    [chat, chatInput, chatLoading, aiLoading, report, buildChatContext]
  );

  const openAi = () => {
    if (aiReady) runAnalysis();
    else setShowSettings(true);
  };

  const saveSettings = async () => {
    try {
      // Rust 端参数是 snake_case，Tauri 桥接强制转 camelCase —— 这里必须传 camelCase
      await invoke("save_ai_config", {
        baseUrl: cfg.base_url,
        apiKey: cfg.api_key,
        model: cfg.model,
        webSearchProvider: cfg.web_search_provider,
        webSearchApiKey: cfg.web_search_api_key,
      });
      setAiReady(true);
      setShowSettings(false);
      runAnalysis();
    } catch (e) {
      setAiError(typeof e === "string" ? e : "保存失败：" + String(e));
    }
  };

  // 长期档案的手动增删。AI 自己记的（remember_fact）也出现在同一列表里，
  // 但只有用户能删——不给模型悄悄抹掉记忆的权力。
  const handleAddFact = async () => {
    const t = newFact.trim();
    if (!t) return;
    try {
      const { facts } = await addProfileFact(t, "user", profile);
      setProfile(facts);
      setNewFact("");
    } catch (e) {
      setAiError("保存长期档案失败：" + String(e));
    }
  };

  const handleRemoveFact = async (id: string) => {
    try {
      setProfile(await removeProfileFact(id, profile));
    } catch (e) {
      setAiError("删除失败：" + String(e));
    }
  };

  // 进入页面时检测是否已配置，并回填已保存的配置 + 回显上次的复盘报告
  useEffect(() => {
    if (!loaded) return;
    invoke<boolean>("ai_configured")
      .then(setAiReady)
      .catch(() => setAiReady(false));
    invoke<{
      base_url: string;
      api_key: string;
      model: string;
      web_search_provider?: string;
      web_search_api_key?: string;
    }>("load_ai_config")
      .then((saved) => {
        if (saved.api_key || saved.base_url || saved.model) {
          setCfg({
            base_url: saved.base_url,
            api_key: saved.api_key,
            model: saved.model,
            web_search_provider: saved.web_search_provider ?? "",
            web_search_api_key: saved.web_search_api_key ?? "",
          });
        }
      })
      .catch(() => {});
    // 回显最近一次持久化的报告 + 追问对话（不必重新调用 AI）
    loadProfile()
      .then(setProfile)
      .catch(() => {});
    loadReport()
      .then((saved) => {
        if (!saved) return;
        let structured = saved.structured;
        let content = saved.content as AdvisorContent | string;
        // 历史报告可能是「模型吐了非法 JSON → 只能存成纯文本」的残次品。
        // 加载时再修一次：jsonrepair 能救回未转义引号这类问题，
        // 让之前那次失败的报告也正常显示成卡片，而不是逼用户重新跑一遍。
        if (!structured && typeof content === "string") {
          const fixed = extractJson(content);
          if (fixed) {
            structured = true;
            content = fixed as unknown as AdvisorContent;
          }
        }
        setReport({ structured, content });
        setChat(saved.chat ?? []);
        setReportRaw(
          typeof content === "string" ? content : JSON.stringify(content)
        );
      })
      .catch(() => {});
  }, [loaded]);

  if (loaded && trades.length === 0) {
    return (
      <div className="page">
        <div className="page-header">
          <div>
            <div className="page-title">复盘</div>
            <div className="page-sub">真实收益 · 跑赢大盘了吗</div>
          </div>
        </div>
        <div className="empty">
          <div className="empty-title">还没有投资数据</div>
          <div className="empty-sub">
            先去<Link to="/entry">录入</Link>投资交易，再到<Link to="/holdings">持仓</Link>
            页同步行情，这里就能算了
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-title">复盘</div>
          <div className="page-sub">真实收益 · 跑赢大盘了吗</div>
        </div>
      </div>

      <div className="card hero-card section-gap">
        <div className="hero-label">XIRR 年化（资金加权）</div>
        <div
          className={`hero-value num ${
            (portfolioXirr ?? 0) > 0
              ? "text-rise"
              : (portfolioXirr ?? 0) < 0
              ? "text-fall"
              : ""
          }`}
        >
          {portfolioXirr == null ? (
            "—"
          ) : (
            <>
              {fmtPct(portfolioXirr).replace("%", "")}
              <span className="hero-dec">%</span>
            </>
          )}
        </div>
        <div className="hero-sub">
          真实收益率，考虑每笔资金进出时间 · 净投入 ¥{fmtMoney(netInvested)}
        </div>
        <div className="hero-metrics">
          <div className="hero-metric">
            <div className="hero-metric-label">当前市值</div>
            <div className="hero-metric-value num">¥{fmtMoney(totalMV)}</div>
          </div>
          <div className="hero-metric">
            <div className="hero-metric-label">累计收益</div>
            <div
              className={`hero-metric-value num ${
                totalPnl > 0 ? "text-rise" : totalPnl < 0 ? "text-fall" : ""
              }`}
            >
              {totalPnl >= 0 ? "+" : ""}¥{fmtMoney(totalPnl)}
            </div>
            <div className="hero-metric-sub">
              持有成本 ¥{fmtMoney(costSum)}
            </div>
          </div>
          <div className="hero-metric">
            <div className="hero-metric-label">最大回撤</div>
            <div className="hero-metric-value num text-fall">
              {dd ? `-${fmtPct(dd.pct)}` : "—"}
            </div>
            <div className="hero-metric-sub">
              {dd ? `${dd.peakDate} → ${dd.troughDate}` : "数据不足"}
            </div>
          </div>
        </div>
      </div>

      <div className="card section-gap">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 12,
            marginBottom: 12,
          }}
        >
          <div className="card-title" style={{ marginBottom: 0 }}>
            收益曲线 vs 沪深300
          </div>
          <div className="range-bar">
            {PRESETS.map((p) => (
              <button
                key={p.key}
                className={`chip ${preset === p.key ? "active" : ""}`}
                onClick={() => {
                  setPreset(p.key);
                  if (p.months === null) setRange(null);
                  else
                    setRange({
                      from:
                        firstDate && shiftMonths(p.months) < firstDate
                          ? firstDate
                          : shiftMonths(p.months),
                      to: todayStr(),
                    });
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
        {series.length > 1 ? (
          <Chart option={compareOption} height={300} />
        ) : (
          <div className="empty">
            <div className="empty-sub">
              {series.length === 1
                ? "今天刚建仓，收益曲线从明天开始积累"
                : "净值数据不足，去持仓页点「同步行情」"}
            </div>
          </div>
        )}
        <div
          style={{
            display: "flex",
            gap: 24,
            marginTop: 12,
            fontSize: 13,
            color: "var(--text-secondary)",
            flexWrap: "wrap",
          }}
        >
          <span>
            区间年化（组合）：
            <b
              className={
                (periodPf ?? 0) > 0
                  ? "text-rise"
                  : (periodPf ?? 0) < 0
                  ? "text-fall"
                  : ""
              }
            >
              {fmtPct(periodPf)}
            </b>
          </span>
          <span>
            区间年化（沪深300）：
            <b
              className={
                (periodBench ?? 0) > 0
                  ? "text-rise"
                  : (periodBench ?? 0) < 0
                  ? "text-fall"
                  : ""
              }
            >
              {fmtPct(periodBench)}
            </b>
          </span>
          <span>
            超额：
            <b
              className={
                periodPf !== null && periodBench !== null
                  ? periodPf - periodBench > 0
                    ? "text-rise"
                    : "text-fall"
                  : ""
              }
            >
              {periodPf !== null && periodBench !== null
                ? fmtPct(periodPf - periodBench)
                : "—"}
            </b>
          </span>
        </div>
      </div>

      <div className="card section-gap">
        <div className="card-title">资产配置变化（近 12 个月月末）</div>
        {alloc.length > 0 ? (
          <Chart option={allocOption} height={260} />
        ) : (
          <div className="empty">
            <div className="empty-sub">数据不足</div>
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
            marginBottom: 12,
          }}
        >
          <span>AI 理财顾问</span>
          <div className="ai-header-actions">
            {/* 联网搜索是可选能力（要用户自己的 Key）。不显式提示的话，
                用户会以为「已经加了联网」→ 问新闻类问题时被答复「查不到」→ 觉得是 bug。
                这枚小标签就是为了消掉这个误会。 */}
            {aiReady && !searchReady && (
              <button
                className="ai-hint-btn"
                onClick={() => setShowSettings(true)}
                title="DeepSeek 自带搜索可直接复用你的 Key；不开启也能用，只是新闻/宏观类问题会明确说查不到"
              >
                联网搜索未开启
              </button>
            )}
            <button className="btn btn-primary" onClick={openAi} disabled={aiLoading}>
              <IconSparkle />
              {aiLoading ? "分析中…" : "AI 复盘"}
            </button>
            <button
              className="btn btn-ghost btn-icon"
              onClick={() => setShowSettings(true)}
              title="AI 设置"
            >
              <IconGear />
            </button>
          </div>
        </div>

        {/* 分析视角选择器已于 2026-09-26 移除：焦点改由 AI 从数据里自动锁定，
            不再让用户在一堆抽象名词里做选择。入口就是上面那个「AI 复盘」按钮。 */}

        {aiError ? (
          <div>
            <div className="toast toast-error">{aiError}</div>
            <button
              className="btn btn-ghost"
              onClick={aiReady ? runAnalysis : () => setShowSettings(true)}
            >
              {aiReady ? "重试" : "去设置"}
            </button>
          </div>
        ) : aiLoading ? (
          <div>
            <div className="advisor-skeleton">
              <span></span>
              <span></span>
              <span></span>
            </div>
            {/* agent 状态条：实时显示模型在思考还是在调工具查数据，
                避免长时间无反馈让用户以为卡死 */}
            <div
              style={{
                marginTop: 10,
                fontSize: 12,
                color: "var(--text-tertiary)",
                textAlign: "center",
              }}
            >
              {aiStatus || "正在思考…"}
              <div style={{ marginTop: 4, opacity: 0.7 }}>
                顾问会边查数据边推理，可能需要 1-3 分钟，请勿关闭页面
              </div>
            </div>
          </div>
        ) : report ? (
          report.structured ? (
            <AdvisorReport
              content={report.content as AdvisorContent}
              checks={advisorFacts.checks}
              onAsk={(q) => void sendChat(q)}
              busy={chatLoading}
              metrics={{
                xirr: portfolioXirr,
                excess:
                  fullPeriodPf !== null && fullPeriodBench !== null
                    ? fullPeriodPf - fullPeriodBench
                    : null,
                drawdown: fullDd ? fullDd.pct : null,
              }}
            />
          ) : (
            /* 解析失败兜底：以前直接把整份 JSON 原文铺在页面上，用户只会看到
               一大坨花括号（2026-10-17 真实发生）。现在收进折叠区，主视线给
               "出了什么事 + 重试"，原文仍保留可查。 */
            <div>
              <div className="toast toast-error" style={{ marginBottom: 10 }}>
                这次报告没能按结构化格式解析（AI 输出里有不合法字符）。可以重新生成一次。
              </div>
              <button
                className="btn btn-ghost"
                onClick={() => void runAnalysis()}
                disabled={aiLoading}
              >
                重新生成
              </button>
              <details className="advisor-raw-box" style={{ marginTop: 12 }}>
                <summary>查看原始内容</summary>
                <pre className="advisor-raw-pre">
                  {String(report.content)}
                </pre>
              </details>
            </div>
          )
        ) : (
          <div className="empty">
            <div className="empty-sub">
              点击右上角「AI 复盘」，让顾问基于当前数据给出分析与建议。
            </div>
          </div>
        )}

        {/* 追问对话：报告不是终点。对话随报告持久化，重开 app 可续聊。
            中文输入法下 Enter 处于组词状态（isComposing）时不触发发送 */}
        {report && !aiLoading && !aiError && (
          <div className="advisor-chat">
            <div className="advisor-chat-title">追问顾问</div>
            {chat.length > 0 && (
              <div className="advisor-chat-list">
                {chat.map((m, i) => (
                  <div
                    key={i}
                    className={`chat-msg ${
                      m.role === "user" ? "chat-user" : "chat-ai"
                    }`}
                  >
                    {/* AI 回答走 Markdown（加粗/列表/表格）；自己发的原样显示 */}
                    {m.role === "user" ? m.content : <Markdown text={m.content} />}
                  </div>
                ))}
              </div>
            )}
            {chatLoading && (
              <div className="chat-status">{aiStatus || "思考中…"}</div>
            )}
            <div className="chat-input-row">
              <input
                className="input"
                value={chatInput}
                placeholder="继续问，比如：餐饮明细拉给我看看"
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    sendChat();
                  }
                }}
                disabled={chatLoading}
              />
              <button
                className="btn btn-primary"
                onClick={() => void sendChat()}
                disabled={chatLoading || !chatInput.trim()}
              >
                发送
              </button>
            </div>
          </div>
        )}
      </div>

      {showSettings && (
        <div className="modal-mask" onClick={() => setShowSettings(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">AI 理财顾问设置</div>
            <div className="modal-sub">
              填写你自己的 OpenAI 兼容接口。配置仅保存在本机（
              MirrorFin/ai_config.json），分析时由本地程序调用，不会上传。
            </div>
            <div className="field" style={{ marginBottom: 14 }}>
              <label className="field-label">API Base URL</label>
              <input
                className="input"
                style={{ width: "100%" }}
                value={cfg.base_url}
                placeholder="https://api.deepseek.com/v1"
                onChange={(e) => setCfg({ ...cfg, base_url: e.target.value })}
              />
            </div>
            <div className="field" style={{ marginBottom: 14 }}>
              <label className="field-label">API Key</label>
              <input
                className="input"
                type="password"
                style={{ width: "100%" }}
                value={cfg.api_key}
                placeholder="sk-..."
                onChange={(e) => setCfg({ ...cfg, api_key: e.target.value })}
              />
            </div>
            <div className="field" style={{ marginBottom: 14 }}>
              <label className="field-label">模型名称</label>
              <input
                className="input"
                style={{ width: "100%" }}
                value={cfg.model}
                placeholder="deepseek-chat"
                onChange={(e) => setCfg({ ...cfg, model: e.target.value })}
              />
            </div>
            {/* 长期档案：AI 记得的事。这是「我明明告诉过你」这类断裂感的解药 */}
            <div
              style={{
                marginTop: 18,
                paddingTop: 16,
                borderTop: "1px solid var(--border)",
              }}
            >
              <div className="modal-sub" style={{ marginBottom: 10 }}>
                <strong>AI 记得的事</strong>（长期档案）— 你亲口说过的稳定设定，
                比如「人情支出是转给父母补贴家用的」。每条都会进入复盘和追问的上下文，
                不用每次重复解释。
                {profile.length > 0 && (
                  <span style={{ color: "var(--text-tertiary)" }}>
                    （{profile.length} 条）
                  </span>
                )}
              </div>
              {profile.length === 0 ? (
                <div className="profile-empty">
                  还没有记录。下面加一条，或在追问里直接告诉它——它会自己记下来。
                </div>
              ) : (
                <ul className="profile-list">
                  {profile.map((f) => (
                    <li key={f.id}>
                      <span>{f.text}</span>
                      <button
                        className="profile-del"
                        title="删除这条"
                        onClick={() => void handleRemoveFact(f.id)}
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <input
                  className="input"
                  style={{ flex: 1 }}
                  value={newFact}
                  placeholder="例：人情支出是转给父母补贴家用"
                  onChange={(e) => setNewFact(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      void handleAddFact();
                    }
                  }}
                />
                <button
                  className="btn btn-ghost"
                  onClick={() => void handleAddFact()}
                  disabled={!newFact.trim()}
                >
                  添加
                </button>
              </div>
            </div>
            {/* 联网搜索：可选能力。不填就不启用，agent 会走「诚实降级」明确说查不到 */}
            <div
              style={{
                marginTop: 18,
                paddingTop: 16,
                borderTop: "1px solid var(--border)",
              }}
            >
              <div className="modal-sub" style={{ marginBottom: 8 }}>
                联网搜索（可选）— 让顾问能查新闻、宏观数据、政策这类实时信息。
                <strong>DeepSeek 内置搜索直接复用你的 Key</strong>
                ，不用另配；不开启也能正常用（行情和基金净值本来就不需要 Key），
                只是这类问题它会明确说"我查不到"，而不是瞎猜。
              </div>
              <div
                style={{
                  fontSize: 12,
                  marginBottom: 12,
                  color: searchReady
                    ? "var(--status-good)"
                    : "var(--text-tertiary)",
                }}
              >
                当前状态：{searchReady ? "已开启" : "未开启"}
              </div>
              <div className="field" style={{ marginBottom: 14 }}>
                <label className="field-label">搜索服务商</label>
                <select
                  className="input"
                  style={{ width: "100%" }}
                  value={cfg.web_search_provider}
                  onChange={(e) =>
                    setCfg({ ...cfg, web_search_provider: e.target.value })
                  }
                >
                  <option value="">不启用</option>
                  {SEARCH_PROVIDERS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label} — {p.hint}
                    </option>
                  ))}
                </select>
              </div>
              {cfg.web_search_provider === "deepseek" ? (
                <div
                  className="modal-sub"
                  style={{ marginBottom: 14, marginTop: -4 }}
                >
                  DeepSeek 内置搜索不需要单独的 Key，直接复用上面填的 API Key
                  （按次计费 ¥5 / 1000 次，只在真的返回结果时收费）。
                </div>
              ) : cfg.web_search_provider ? (
                <div className="field" style={{ marginBottom: 14 }}>
                  <label className="field-label">搜索 API Key</label>
                  <input
                    className="input"
                    type="password"
                    style={{ width: "100%" }}
                    value={cfg.web_search_api_key}
                    placeholder="填对应服务商的 Key"
                    onChange={(e) =>
                      setCfg({ ...cfg, web_search_api_key: e.target.value })
                    }
                  />
                </div>
              ) : null}
            </div>
            <div className="modal-actions">
              <button
                className="btn btn-ghost"
                onClick={() => setShowSettings(false)}
              >
                取消
              </button>
              <button className="btn btn-primary" onClick={saveSettings}>
                保存并分析
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
