import { fetch } from "@tauri-apps/plugin-http";
import {
  getMeta,
  latestNav,
  listAssets,
  listAssetsForCategorySync,
  listNavSnapshots,
  setAssetCategoryAuto,
  setMeta,
  updateAssetName,
  upsertBenchmark,
  upsertNavSnapshots,
} from "./db";
import { guessAssetCategory } from "./db";
import {
  allNavsSettled,
  mergeNavPoints,
  parseLatestNavFromHtml,
} from "./analytics";
import type {
  Asset,
  AssetCategory,
  ClosePoint,
  NavPoint,
} from "./types";

/**
 * 行情数据源（设计文档 §3.4，均为非官方公开接口）：
 * - 基金全量历史净值：天天基金 pingzhongdata 的 Data_netWorthTrend
 * - 基金最新净值补充：f10/lsjz（必须带 Referer，详见 fetchRecentNavFromApi）
 * - 基金名称：pingzhongdata 的 fS_name（fundgz 估值接口已失效）
 * - 股票/指数日K：腾讯 web.ifzq.gtimg.cn
 * - 股票名称/现价：qt.gtimg.cn
 * 定位是日复盘（日收盘），不做盘中实时。
 */

export const BENCHMARK_CSI300 = "sh000300";

/** 6 位股票代码 → 腾讯格式（6 开头沪市，其余深市；指数直接用 sh000300 这类） */
export function toTencentCode(code: string): string {
  if (/^(sh|sz)/i.test(code)) return code.toLowerCase();
  return code.startsWith("6") ? `sh${code}` : `sz${code}`;
}

// ---------- 基金 ----------

/** 从 pingzhongdata 文本提取净值走势数组 */
function parseNetWorthTrend(text: string): { x: number; y: number }[] {
  const m = text.match(/var\s+Data_netWorthTrend\s*=\s*(\[[\s\S]*?\])\s*;/);
  if (!m) return [];
  try {
    return JSON.parse(m[1]) as { x: number; y: number }[];
  } catch {
    return [];
  }
}

/**
 * pingzhongdata 原始文本，带进程内缓存（TTL 5 分钟）。
 *
 * 为什么要缓存：这个文件约 145KB，而现在有 3 个功能都读它——
 * 净值同步（Data_netWorthTrend）、名称补全、基金表现（经理/排名/评分）。
 * 不缓存的话，agent 追问一次「这只基金最近怎么样」就会重复下载同一份文件。
 * TTL 取 5 分钟：够覆盖一轮 agent 循环里的多次调用，又不会让数据明显变旧。
 */
const PZ_CACHE_TTL_MS = 5 * 60 * 1000;
const pzCache = new Map<string, { text: string; at: number }>();

async function fetchPingzhongData(code: string): Promise<string> {
  const hit = pzCache.get(code);
  if (hit && Date.now() - hit.at < PZ_CACHE_TTL_MS) return hit.text;
  const res = await fetch(
    `https://fund.eastmoney.com/pingzhongdata/${code}.js`,
    { method: "GET" }
  );
  if (!res.ok) throw new Error(`基金数据请求失败 HTTP ${res.status}`);
  const text = await res.text();
  pzCache.set(code, { text, at: Date.now() });
  return text;
}

const recentNavCache = new Map<string, { rows: NavPoint[]; at: number }>();

/**
 * 补充源：pingzhongdata 对个别基金会滞后好几个交易日
 * （实测宝盈纳指 QDII 019736/019737 停在 12-04，而官方净值已到 12-07），
 * 用 f10/lsjz 拉最近 20 条补上。
 * 这个接口必须带 Referer，否则返回 {"Data":"","ErrCode":-999} 空数据 ——
 * 当年注释里「被反爬拦截」的真实原因就是漏了请求头，不是域名不通。
 */
async function fetchRecentNavFromApi(code: string): Promise<NavPoint[]> {
  const hit = recentNavCache.get(code);
  if (hit && Date.now() - hit.at < PZ_CACHE_TTL_MS) return hit.rows;
  const res = await fetch(
    `https://api.fund.eastmoney.com/f10/lsjz?fundCode=${code}&pageIndex=1&pageSize=20`,
    {
      method: "GET",
      headers: { Referer: "https://fundf10.eastmoney.com/" },
    }
  );
  if (!res.ok) throw new Error(`历史净值接口 HTTP ${res.status}`);
  const j = (await res.json()) as {
    Data?: { LSJZList?: { FSRQ?: string; DWJZ?: string }[] } | string;
  };
  const list =
    typeof j.Data === "object" && j.Data ? j.Data.LSJZList ?? [] : [];
  if (list.length === 0)
    throw new Error("历史净值接口返回空（缺 Referer 或被限流）");
  const rows = list
    .filter((r) => r.FSRQ && r.DWJZ && Number.isFinite(Number(r.DWJZ)))
    .map((r) => ({ date: r.FSRQ!, nav: Number(r.DWJZ) }));
  recentNavCache.set(code, { rows, at: Date.now() });
  return rows;
}

/** 兜底源：基金主页不需要 Referer，能拿到最新一条单位净值 */
async function fetchLatestNavFromHome(code: string): Promise<NavPoint[]> {
  const res = await fetch(`https://fund.eastmoney.com/${code}.html`, {
    method: "GET",
  });
  if (!res.ok) throw new Error(`基金主页 HTTP ${res.status}`);
  const p = parseLatestNavFromHtml(await res.text());
  if (!p) throw new Error("基金主页未解析出最新净值");
  return [p];
}

/** 基金历史净值（近 400 个交易日）：pingzhongdata 全量 + 补充源补最新 */
export async function fetchFundHistory(code: string): Promise<NavPoint[]> {
  const text = await fetchPingzhongData(code);
  const base = parseNetWorthTrend(text)
    .filter((p) => Number.isFinite(p.y))
    .map((p) => ({ date: msToLocalDate(p.x), nav: p.y }));
  // 两条补充源谁通走谁；都失败只降级，不让整轮同步挂掉，但留下可查的原因。
  let extra: NavPoint[] = [];
  try {
    extra = await fetchRecentNavFromApi(code);
  } catch (e1) {
    try {
      extra = await fetchLatestNavFromHome(code);
    } catch (e2) {
      console.warn(
        `[nav] ${code} 补充净值源均不可用：${String(e1)} / ${String(
          e2
        )}；沿用 pingzhongdata`
      );
    }
  }
  return mergeNavPoints(base, extra);
}

export interface FundInfo {
  code: string;
  name: string;
  nav: number;
  date: string;
}

/** 毫秒时间戳 → 本地 YYYY-MM-DD（净值日期按本地时区，不用 UTC） */
function msToLocalDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

/**
 * 基金名称 + 最新净值。
 * 数据源：天天基金 pingzhongdata（fundgz 当日估值接口已失效，返回 404 页）。
 * 返回 JS 变量声明文本，正则提取 fS_name 与 Data_netWorthTrend 尾点。
 */
export async function fetchFundInfo(code: string): Promise<FundInfo | null> {
  let text: string;
  try {
    text = await fetchPingzhongData(code);
  } catch {
    return null;
  }
  const nameM = text.match(/var\s+fS_name\s*=\s*"([^"]*)"/);
  if (!nameM || !nameM[1]) return null;
  const arr = parseNetWorthTrend(text);
  const last = arr[arr.length - 1];
  const nav = last && Number.isFinite(last.y) ? last.y : NaN;
  const date = last ? msToLocalDate(last.x) : "";
  return { code, name: nameM[1], nav, date };
}

// ---------- 基金表现（实时：业绩 / 同类排名 / 经理 / 能力评分） ----------

export interface FundPerformance {
  code: string;
  名称?: string;
  /** 阶段收益率，字符串百分比（如 "2.64"），取自 syl_* 变量 */
  近1月收益率?: string;
  近6月收益率?: string;
  近1年收益率?: string;
  近3年收益率?: string;
  /** 同类排名，形如 "182/627"（第 182 名 / 共 627 只） */
  同类排名?: string;
  能力评分?: {
    综合?: string;
    选证能力?: number;
    收益率?: number;
    抗风险?: number;
    稳定性?: number;
    管理规模?: number;
  };
  现任经理?: {
    姓名?: string;
    从业时长?: string;
    管理规模?: string;
    能力分?: string;
    任期收益百分比?: number;
    同类平均收益百分比?: number;
  };
  /** 数据源标注的截止日（pingzhongdata 的 jzrq），用于提醒 AI 这是快照而非今日实时 */
  数据截止日?: string;
}

/** 从 pingzhongdata 文本里提取一个 var 的 JSON 值（数组或对象），失败返回 null */
function extractJsJson<T>(text: string, varName: string): T | null {
  const m = text.match(
    new RegExp(`var\\s+${varName}\\s*=\\s*(\\[[\\s\\S]*?\\]|\\{[\\s\\S]*?\\})\\s*;`)
  );
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as T;
  } catch {
    return null;
  }
}

/** 从 pingzhongdata 文本里提取 var x="..." 形式的字符串 */
function extractJsStr(text: string, varName: string): string | undefined {
  const m = text.match(new RegExp(`var\\s+${varName}\\s*=\\s*"([^"]*)"`));
  return m?.[1];
}

/**
 * 基金表现（外部实时数据，2026-10-15 新增）：
 * 阶段收益、同类排名、五维能力评分、现任经理与任期收益对比。
 *
 * 数据源与净值同步同为 pingzhongdata（走缓存，不额外下载），其中
 * Data_currentFundManager 带 jzrq 截止日——是活数据，不是静态快照。
 * AI 用它回答「这只基金最近表现怎么样 / 经理靠不靠谱 / 同类里排第几」。
 */
export async function fetchFundPerformance(
  code: string
): Promise<FundPerformance | null> {
  try {
    const text = await fetchPingzhongData(code);
    const out: FundPerformance = {
      code,
      名称: extractJsStr(text, "fS_name"),
      近1月收益率: extractJsStr(text, "syl_1n"),
      近6月收益率: extractJsStr(text, "syl_6y"),
      近1年收益率: extractJsStr(text, "syl_1y"),
      近3年收益率: extractJsStr(text, "syl_3y"),
    };

    // 同类排名：Data_rateInSimilarType 是 [{x,y,sc}] 时间序列，取最新一点
    const rank = extractJsJson<{ y: number; sc: string }[]>(
      text,
      "Data_rateInSimilarType"
    );
    if (rank && rank.length > 0) {
      const last = rank[rank.length - 1];
      if (last?.y && last?.sc) out.同类排名 = `${last.y}/${last.sc}`;
    }

    // 五维能力评分
    const ev = extractJsJson<{
      avr?: string;
      data?: number[];
    }>(text, "Data_performanceEvaluation");
    if (ev?.data && ev.data.length >= 5) {
      out.能力评分 = {
        综合: ev.avr,
        选证能力: ev.data[0],
        收益率: ev.data[1],
        抗风险: ev.data[2],
        稳定性: ev.data[3],
        管理规模: ev.data[4],
      };
    }

    // 现任经理（可能有多位，取第一位）
    const mgrs = extractJsJson<
      {
        name?: string;
        workTime?: string;
        fundSize?: string;
        power?: { avr?: string; jzrq?: string };
        profit?: { series?: { data?: { y?: number }[] }[]; jzrq?: string };
      }[]
    >(text, "Data_currentFundManager");
    const m = mgrs?.[0];
    if (m?.name) {
      const profit = m.profit?.series?.[0]?.data ?? [];
      out.现任经理 = {
        姓名: m.name,
        从业时长: m.workTime,
        管理规模: m.fundSize,
        能力分: m.power?.avr,
        任期收益百分比: profit[0]?.y,
        同类平均收益百分比: profit[1]?.y,
      };
      out.数据截止日 = m.power?.jzrq ?? m.profit?.jzrq;
    }

    // 核心字段全空 = 解析失败（页面结构变了），按失败处理，别让 AI 拿到半截数据
    if (
      !out.近1年收益率 &&
      !out.同类排名 &&
      !out.能力评分 &&
      !out.现任经理
    ) {
      return null;
    }
    return out;
  } catch {
    return null;
  }
}

// ---------- 股票 / 指数 ----------

export async function fetchStockHistory(
  tcode: string
): Promise<ClosePoint[]> {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tcode},day,,,400,qfq`;
  const res = await fetch(url, { method: "GET" });
  if (!res.ok) throw new Error(`股票行情请求失败 HTTP ${res.status}`);
  const json = await res.json();
  const d = json?.data?.[tcode];
  const rows: unknown[] = d?.qfqday ?? d?.day ?? [];
  return rows
    .map((r) => {
      const arr = r as (string | number)[];
      return { date: String(arr[0]), close: parseFloat(String(arr[2])) };
    })
    .filter((r) => r.date && Number.isFinite(r.close))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

export interface StockInfo {
  name: string;
  price: number;
}

export async function fetchStockInfo(
  tcode: string
): Promise<StockInfo | null> {
  const res = await fetch(`https://qt.gtimg.cn/q=${tcode}`, { method: "GET" });
  if (!res.ok) return null;
  // 腾讯行情接口返回 GBK 编码，直接 text() 按 UTF-8 解会乱码
  const buf = await res.arrayBuffer();
  const text = new TextDecoder("gbk").decode(buf);
  const parts = text.split("~");
  if (parts.length < 4 || !parts[1]) return null;
  const price = parseFloat(parts[3]);
  return { name: parts[1], price: Number.isFinite(price) ? price : NaN };
}

// ---------- 指数 / 个股行情（实时） ----------

export interface MarketQuote {
  代码: string;
  名称?: string;
  最新价?: number;
  涨跌?: number;
  涨跌幅百分比?: number;
  /** 行情时间，格式 YYYY-MM-DD HH:MM（腾讯返回的是 YYYYMMDDHHMMSS） */
  时间?: string;
  /** 计价单位（仅外盘商品有：纽约金是 美元/盎司，别跟国内 元/份 的 ETF 混着说） */
  计价?: string;
}

/** 外盘商品计价单位。不加这层，AI 会把 4184 美元的黄金说成人民币。 */
const HF_UNIT: Record<string, string> = {
  HF_GC: "美元/盎司",
  HF_SI: "美元/盎司",
  HF_CL: "美元/桶",
  HF_HG: "美元/磅",
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * 解析腾讯 qt.gtimg.cn 的返回文本（纯函数，便于单测）。
 *
 * 两种行格式混在同一个响应里：
 * - A 股/指数：`v_sh000300="1~沪深300~000300~4166.01~..."`（~ 分隔，88 个字段）
 * - 外盘商品：`v_hf_GC="4184.85,0.35,...,2026-10-17,纽约黄金"`（逗号分隔，14 个字段）
 * 必须分支解析：HF 行字段数远小于 33，混用一套逻辑会被整只判掉。
 */
export function parseQuoteText(text: string): MarketQuote[] {
  const out: MarketQuote[] = [];
  for (const seg of text.split(";")) {
    const line = seg.trim();
    if (!line) continue;
    // 代码直接从响应变量名取（v_sh000300 / v_hf_GC）——别用字段里的裸数字
    // 再套 toTencentCode：000300、518880 这类 0 开头的会被错判成深市（sz前缀）。
    const head = line.match(/^v_([A-Za-z0-9_]+)="([^"]*)"/);
    if (!head) continue;
    const key = head[1];
    const body = head[2];

    // ① 外盘商品/期货：逗号分隔 14 字段
    if (/^hf_/i.test(key)) {
      const f = body.split(",");
      const price = Number.parseFloat(f[0]);
      if (!Number.isFinite(price)) continue;
      const prev = Number.parseFloat(f[7]);
      const pct = Number.parseFloat(f[1]);
      const date = (f[12] ?? "").trim();
      const hhmm = (f[6] ?? "").trim().slice(0, 5);
      out.push({
        代码: key,
        名称: (f[13] ?? "").trim() || key,
        最新价: price,
        涨跌: Number.isFinite(prev) ? r2(price - prev) : undefined,
        涨跌幅百分比: Number.isFinite(pct) ? pct : undefined,
        时间: date ? `${date} ${hhmm}` : undefined,
        计价: HF_UNIT[key.toUpperCase()],
      });
      continue;
    }

    // ② A 股 / 指数：~ 分隔
    const p = body.split("~");
    if (p.length < 33 || !p[1] || !p[3]) continue;
    const ts = p[30] ?? "";
    const time =
      ts.length >= 12
        ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(
            8,
            10
          )}:${ts.slice(10, 12)}`
        : undefined;
    out.push({
      代码: key.toLowerCase(),
      名称: p[1],
      最新价: Number.parseFloat(p[3]),
      涨跌: Number.parseFloat(p[31]),
      涨跌幅百分比: Number.parseFloat(p[32]),
      时间: time,
    });
  }
  return out;
}

/**
 * 指数 / 个股实时行情（2026-10-15 新增，供 agent 回答"大盘现在怎么样"）。
 * 数据源：腾讯 qt.gtimg.cn（GBK 编码，必须 TextDecoder('gbk') 解码）。
 * 一次可查多个代码，失败的单只不阻断其他。
 */
export async function fetchMarketQuote(
  tcodes: string[]
): Promise<MarketQuote[]> {
  if (tcodes.length === 0) return [];
  // 外盘商品代码（hf_GC）区分大小写，腾讯只认大写后缀；sh/sz 用小写
  const norm = tcodes.map((c) =>
    /^hf_/i.test(c) ? "hf_" + c.slice(3).toUpperCase() : c.toLowerCase()
  );
  try {
    const res = await fetch(
      `https://qt.gtimg.cn/q=${norm.join(",")}`,
      { method: "GET" }
    );
    if (!res.ok) return [];
    const buf = await res.arrayBuffer();
    const text = new TextDecoder("gbk").decode(buf);
    return parseQuoteText(text);
  } catch {
    return [];
  }
}

// ---------- 同步落库 ----------

/** 官方"基金类型" → 六档映射规则（顺序即优先级） */
const OFFICIAL_CATEGORY_RULES: [RegExp, AssetCategory][] = [
  [/货币/, "money"],
  [/债券/, "bond"],
  [/商品/, "commodity"],
  [/QDII/i, "qdii"],
  [/FOF/, "mixed"],
  [/股票|指数/, "stock"],
  [/混合/, "mixed"],
];

/** 官方类型字符串 → 六档；未命中时按名称兜底猜 */
export function mapOfficialCategory(
  official: string,
  name: string
): AssetCategory {
  for (const [re, cat] of OFFICIAL_CATEGORY_RULES) {
    if (re.test(official)) return cat;
  }
  return guessAssetCategory(name, "fund");
}

/**
 * 天天基金 f10 基本概况页 → 官方"基金类型"字段 → 六档。
 * 例：013580 → "债券型-混合一级" → bond。
 * 失败返回 null（调用方跳过，不阻塞同步）。
 */
export async function fetchFundCategory(
  code: string,
  name: string
): Promise<AssetCategory | null> {
  try {
    const res = await fetch(
      `https://fundf10.eastmoney.com/jbgk_${code}.html`,
      { method: "GET" }
    );
    if (!res.ok) return null;
    const text = await res.text();
    const m = text.match(/基金类型<\/th>\s*<td[^>]*>([^<]+)</);
    const off = m?.[1]?.trim();
    if (!off) return null;
    return mapOfficialCategory(off, name);
  } catch {
    return null;
  }
}

// ---------- 基金档案（AI 基金体检的数据源） ----------

export interface FundProfile {
  code: string;
  /** 官方类型（如"指数型-股票"） */
  officialType: string | null;
  setupDate: string | null;
  /** 原始字符串，如"10.57亿元（截止至：2026年06月30日）" */
  assetSize: string | null;
  company: string | null;
  manager: string | null;
  mgmtFee: string | null;
  custodyFee: string | null;
  serviceFee: string | null;
  maxSubFee: string | null;
  maxRedeemFee: string | null;
  benchmark: string | null;
  trackingTarget: string | null;
}

/** 从 jbgk 页按 th 字段名提取相邻 td 文本（剥掉内部 a/span 标签） */
function extractF10Field(text: string, field: string): string | null {
  const re = new RegExp(
    field + "</th>\\s*<td[^>]*>([\\s\\S]*?)</td>"
  );
  const m = text.match(re);
  if (!m || !m[1]) return null;
  const v = m[1]
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return v || null;
}

/**
 * 天天基金 f10 基本概况页 → 基金档案（基金公司/经理/规模/费率/基准等）。
 * 与 fetchFundCategory 同一页面，UTF-8 可直接 text() 解析。
 * 失败返回 null（AI 工具层会转成「档案拉取失败」提示，不阻塞分析）。
 */
export async function fetchFundProfile(
  code: string
): Promise<FundProfile | null> {
  try {
    // 超时保护：agent 循环里同步等待这个请求，网络挂死会让整个分析卡住不返回。
    // AbortSignal.timeout 在现代 Tauri webview 可用，缺失时退回不设超时（与旧逻辑一致）。
    const opts: RequestInit = { method: "GET" };
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
      opts.signal = AbortSignal.timeout(10_000);
    }
    const res = await fetch(
      `https://fundf10.eastmoney.com/jbgk_${code}.html`,
      opts
    );
    if (!res.ok) return null;
    const text = await res.text();
    const profile: FundProfile = {
      code,
      officialType: extractF10Field(text, "基金类型"),
      setupDate: extractF10Field(text, "成立日期/规模"),
      assetSize: extractF10Field(text, "净资产规模"),
      company: extractF10Field(text, "基金管理人"),
      manager: extractF10Field(text, "基金经理人"),
      mgmtFee: extractF10Field(text, "管理费率"),
      custodyFee: extractF10Field(text, "托管费率"),
      serviceFee: extractF10Field(text, "销售服务费率"),
      maxSubFee: extractF10Field(text, "最高申购费率"),
      maxRedeemFee: extractF10Field(text, "最高赎回费率"),
      benchmark: extractF10Field(text, "业绩比较基准"),
      trackingTarget: extractF10Field(text, "跟踪标的"),
    };
    // 页面存在但核心字段全空 = 解析失败（页面结构变了），按失败处理
    if (!profile.officialType && !profile.company && !profile.setupDate) {
      return null;
    }
    return profile;
  } catch {
    return null;
  }
}

/** 同步单个标的的净值快照（增量：已入库的也 upsert 覆盖，代价很小） */
export async function syncAssetSnapshots(asset: Asset): Promise<number> {
  const rows =
    asset.type === "fund"
      ? await fetchFundHistory(asset.code)
      : (await fetchStockHistory(toTencentCode(asset.code))).map((r) => ({
          date: r.date,
          nav: r.close,
        }));
  // 源站返回 200 但净值数组没解析出来时，原来会写入 0 行仍被算作「同步成功」。
  // 明确抛错，让外层按失败处理并把原因带进提示。
  if (rows.length === 0)
    throw new Error(`${asset.code} 净值数据为空（源站格式变化或反爬）`);
  await upsertNavSnapshots(asset.id, rows);
  return rows.length;
}

export async function syncBenchmark(): Promise<number> {
  const rows = await fetchStockHistory(BENCHMARK_CSI300);
  await upsertBenchmark(BENCHMARK_CSI300, rows);
  return rows.length;
}

export interface SyncResult {
  ok: boolean;
  message: string;
}

/** 并发池：最多 size 个任务同时跑，结果按原顺序返回 */
async function mapPool<T, R>(
  items: T[],
  size: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(size, items.length) },
    async () => {
      while (cursor < items.length) {
        const i = cursor++;
        results[i] = await fn(items[i], i);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

// ---------- 自动同步节流（2026-09-26） ----------

/**
 * 基金净值公布的时点：收盘后才陆续发布，多数集中在 19:00-23:00，QDII 还要延后 1-2 天。
 * 取 20:00 作为「当天净值大概率已出」的分界——早于此不算过期。
 * 用配早 der 会导致每天早上打开 app 都误判为「数据过期」而重拉一次。
 */
const NAV_PUBLISH_HOUR = 20;

/** 两次自动同步之间的最小间隔：防抖（用户反复开关 app / 反复切页面） */
const AUTOSYNC_DEBOUNCE_MS = 3 * 60 * 60 * 1000;

const META_LAST_TRY = "nav_sync_last_try";
const META_LAST_EXPECTED = "nav_sync_last_expected";

function dateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 「此刻理论上能拿到的最新净值日」。
 * 净值日只在交易日推进，所以周六日是停住的：
 * - 周六/周日：认为最新是上一个工作日（周五）
 * - 工作日但还没到公布时间：认为最新是上一个交易日
 * - 工作日 20:00 之后：认为最新是今天
 * 节假日不维护日历——由「已结算完成的 expected 不再重试」规则兜底（详见 syncAllMarketData）。
 */
export function expectedNavDate(now: Date = new Date()): string {
  const d = new Date(now.getTime());
  const dow = d.getDay(); // 0=周日 6=周六
  if (dow === 0) d.setDate(d.getDate() - 2);
  else if (dow === 6) d.setDate(d.getDate() - 1);
  else if (d.getHours() < NAV_PUBLISH_HOUR) {
    d.setDate(d.getDate() - 1);
    const w = d.getDay();
    if (w === 0) d.setDate(d.getDate() - 2);
    else if (w === 6) d.setDate(d.getDate() - 1);
  }
  return dateStr(d);
}

export interface SyncOptions {
  /** true = 忽略所有节流规则强制拉（启动时 / 用户手动点「同步」，必须立刻有反馈） */
  force?: boolean;
}

// ---------- 全量同步 ----------

/**
 * 增量同步行情：自动调用时会先过一遍节流规则，force 调用永远放行。
 * 应用启动时由首页用 force 拉一次，保证「打开就是最新」。
 *
 * 节流规则（按顺序判定，命中任一条就跳过，不产生网络请求）：
 *   R0 有标的完全没有净值快照 → 放行（新标的必须拉历史，否则后续全部算不出来）
 *   R1 所有标的最新净值日 >= 预期净值日 → 跳过（数据已是理论最新）
 *   R2 距上次尝试 < 3 小时 → 跳过（防抖）
 *   R3 预期净值日与上次「全量结算完成」时相同 → 跳过
 *      —— 兜住周末/节假日（净值日不推进 → 零次请求）。
 *         last_expected 只在所有标的都拿到预期净值日时才写；
 *         半齐状态（QDII 分批公布）不写，3 小时后或下次启动会重试。
 * 失败时不写 last_expected（只写 last_try），所以 3 小时后会被允许重试一次。
 *
 * 网络失败不阻塞使用，返回提示信息。
 */
export async function syncAllMarketData(
  opts?: SyncOptions,
  onProgress?: (done: number, total: number) => void
): Promise<SyncResult> {
  const force = opts?.force === true;

  // 同进程去重：页面反复挂载时不该并发起两轮网络请求
  if (inflight && !force) return inflight;

  const task = doSyncAllMarketData(onProgress, force);
  inflight = task;
  try {
    return await task;
  } finally {
    inflight = null;
  }
}

/** 正在进行的同步任务（防止并发重复拉取） */
let inflight: Promise<SyncResult> | null = null;

async function doSyncAllMarketData(
  onProgress: ((done: number, total: number) => void) | undefined,
  force: boolean
): Promise<SyncResult> {
  try {
    const assets = await listAssets();
    // 增量检测：并行查所有标的最新净值
    const lasts = await Promise.all(assets.map((a) => latestNav(a.id)));
    const expected = expectedNavDate();

    // 自动模式下的三条跳过规则（手动 force 时全部跳过判定）
    const hasEmptyAsset = lasts.some((l) => !l);
    if (!force && !hasEmptyAsset) {
      if (lasts.every((l) => l!.date >= expected))
        return { ok: true, message: "行情已是最新" };
      const lastTry = Number((await getMeta(META_LAST_TRY)) ?? 0);
      if (Number.isFinite(lastTry) && Date.now() - lastTry < AUTOSYNC_DEBOUNCE_MS)
        return { ok: true, message: "行情已是最新" };
      const lastExpected = await getMeta(META_LAST_EXPECTED);
      if (lastExpected === expected)
        return { ok: true, message: "行情已是最新" };
    }
    // 记录本次尝试时间（失败也记，配合 R2 抑制连续失败时空转）
    await setMeta(META_LAST_TRY, String(Date.now())).catch(() => {});
    // 需要官方类型校准的基金（未被手动改过 category 的）
    let calibratable = new Set<number>();
    try {
      calibratable = new Set(
        (await listAssetsForCategorySync()).map((x) => x.id)
      );
    } catch {
      /* 查询失败就跳过校准 */
    }
    let okCount = 0;
    let done = 0;
    const failed: string[] = [];
    /** 失败原因去重后附在提示里，避免 catch 吞错导致「只报代码不报为什么」 */
    const errorReasons = new Set<string>();
    const total = assets.length;

    // 基准和标的并行，互不阻塞
    const benchmarkP = syncBenchmark().catch(() => {
      /* 基准失败不阻塞 */
    });
    await mapPool(assets, 6, async (a) => {
      try {
        await syncAssetSnapshots(a);
        // 名称缺失（等于代码）时顺手补全
        if (a.name === a.code) {
          const info =
            a.type === "fund"
              ? await fetchFundInfo(a.code)
              : await fetchStockInfo(toTencentCode(a.code));
          if (info && info.name) await updateAssetName(a.id, info.name);
        }
        // 官方类型校准：从 f10 基金档案拉"基金类型"，比名称关键词准
        if (a.type === "fund" && calibratable.has(a.id)) {
          const cat = await fetchFundCategory(a.code, a.name);
          if (cat) await setAssetCategoryAuto(a.id, cat);
        }
        okCount++;
      } catch (e) {
        failed.push(a.code);
        const raw = e instanceof Error ? e.message : String(e);
        errorReasons.add(raw.replace(/\s+/g, " ").slice(0, 80));
      } finally {
        done++;
        onProgress?.(done, total);
      }
    });
    await benchmarkP;

    if (failed.length > 0) {
      // 失败不记录 expected —— 下次 app 启动（超过 3 小时）会再试一次，
      // 而不是被「同一净值日只试一次」规则挡到明天。
      const reasons = [...errorReasons].slice(0, 2).join(" / ");
      return {
        ok: false,
        message: `已同步 ${okCount} 只，${failed.length} 只失败：${failed.join(
          "、"
        )}${reasons ? `（原因：${reasons}）` : ""}`,
      };
    }
    // 只有「所有标的都拿到预期净值日」才算这个净值日同步完成。
    // 净值分批公布（境内当晚、QDII T+1/T+2）时半齐状态不写 last_expected，
    // 否则 R3 会把当天剩余时间全锁死，白天打开多少次都补不上数据。
    const after = await Promise.all(assets.map((a) => latestNav(a.id)));
    if (allNavsSettled(after.map((l) => l?.date ?? null), expected)) {
      await setMeta(META_LAST_EXPECTED, expected).catch(() => {});
    }
    return { ok: true, message: "行情同步完成" };
  } catch (e) {
    return { ok: false, message: `行情同步失败：${String(e)}` };
  }
}

/** 两个 YYYY-MM-DD 相差几天 */
function dayDiff(a: string, b: string): number {
  return Math.abs(
    (new Date(a + "T00:00:00").getTime() - new Date(b + "T00:00:00").getTime()) /
      86400000
  );
}

/**
 * 申购对应的净值点（2026-10-19 新增，配合「按金额记」）。
 *
 * 和 navOnDate 的关键区别：**只往后找，绝不回退到申购日之前**。
 * 因为买基金永远不会给你前一天的净值——回退会算出一个看起来合理、
 * 其实完全错的份额（比"查不到"危险得多）。
 *
 * 逻辑：先找申购日当天；没有就找之后的第一个净值（周末/节假日下单，
 * 实际按下一交易日净值成交），最多容忍 ±withinDays 天。都没有 = 净值还没公布。
 */
export async function navForPurchase(
  asset: Asset,
  date: string,
  withinDays = 5
): Promise<{ nav: number; date: string } | null> {
  const pick = (points: { date: string; nav: number }[]) =>
    points.find(
      (p) => p.date >= date && dayDiff(p.date, date) <= withinDays
    ) ?? null;

  const local = await listNavSnapshots(asset.id);
  const hit = pick(local);
  if (hit) return { nav: hit.nav, date: hit.date };
  try {
    await syncAssetSnapshots(asset);
    const fresh = await listNavSnapshots(asset.id);
    const h2 = pick(fresh);
    return h2 ? { nav: h2.nav, date: h2.date } : null;
  } catch {
    return null;
  }
}

/** 某标的某日的净值：先查快照，缺了则在线拉历史再找，最后兜底用最近一个净值 */
export async function navOnDate(
  asset: Asset,
  date: string
): Promise<number | null> {
  const local = await listNavSnapshots(asset.id);
  const hit = local.find((p) => p.date === date);
  if (hit) return hit.nav;
  try {
    await syncAssetSnapshots(asset);
    const fresh = await listNavSnapshots(asset.id);
    const exact = fresh.find((p) => p.date === date);
    if (exact) return exact.nav;
    const before = fresh.filter((p) => p.date <= date).pop();
    return before?.nav ?? fresh[fresh.length - 1]?.nav ?? null;
  } catch {
    const before = local.filter((p) => p.date <= date).pop();
    return before?.nav ?? local[local.length - 1]?.nav ?? null;
  }
}
