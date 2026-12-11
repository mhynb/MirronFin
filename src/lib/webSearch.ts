/**
 * 通用联网搜索（2026-10-15 新增，为 agent 补上「实时信息」这条腿）。
 *
 * 为什么需要：agent 的本地工具只能查用户自己的记账与持仓数据，外加少数
 * 基金/行情接口。遇到宏观数据、政策、新闻、产品规则这类问题，模型只能拿
 * 训练知识答——那就是幻觉。联网搜索让它在没数据时有地方可查。
 *
 * 设计原则：
 * - **可选能力**：不配 key 就不能用，工具会明确返回"未配置"，AI 据此走诚实降级，
 *   而不是假装自己知道。不引入强制的外部依赖，本地优先的调性不变。
 * - **配置放在 ai_config.json**（与 LLM key 同一处），由 Rust 侧持久化。
 * - **响应结构尽力解析**：各家返回的字段名不一样，这里用启发式找"含链接的结果数组"，
 *   找不到就退回原文摘要——宁可给一段不那么整齐的内容，也不要因为字段改名而整体失效。
 */

import { invoke } from "@tauri-apps/api/core";
// 必须用 Tauri 的 HTTP 插件，不能用浏览器 fetch：
// webview 里跨域请求会被 CORS 拦死（这些搜索 API 都不返回 CORS 头）。
// 2026-10-17 发现：这里原本用的是全局 fetch，导致联网搜索在打包后从来没通过过。
import { fetch } from "@tauri-apps/plugin-http";

export type SearchProvider = "deepseek" | "bocha" | "tavily" | "brave";

export const SEARCH_PROVIDERS: { id: SearchProvider; label: string; hint: string }[] = [
  {
    id: "deepseek",
    label: "DeepSeek 内置搜索（推荐·不用另配 Key）",
    hint: "直接复用你的 DeepSeek Key，¥5/1000 次",
  },
  {
    id: "bocha",
    label: "博查",
    hint: "open.bochaai.com 注册送额度，中文结果好",
  },
  { id: "tavily", label: "Tavily", hint: "海外主流，英文内容强" },
  { id: "brave", label: "Brave Search", hint: "有免费额度" },
];

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchOutcome {
  ok: boolean;
  /** 未配置 / 失败原因，AI 会据此告诉用户它查不到 */
  error?: string;
  results?: SearchResult[];
  /** Tavily 会直接给一段综合答案，有就带上 */
  answer?: string;
}

interface AiConfig {
  base_url?: string;
  api_key?: string;
  web_search_provider?: string;
  web_search_api_key?: string;
}

export interface SearchConfig {
  provider: SearchProvider;
  key: string;
  /** deepseek 内置搜索要靠它拼端点 */
  baseUrl?: string;
}

/**
 * DeepSeek 的搜索端点在 `/v1/tools/search`。用户填的 Base URL 可能带 `/v1`
 * 也可能不带（`https://api.deepseek.com` / `.../v1` / 末尾斜杠），统一归一化。
 */
export function deepseekSearchUrl(baseUrl: string): string {
  const b = baseUrl.trim().replace(/\/+$/, "");
  return /\/v1$/.test(b) ? `${b}/tools/search` : `${b}/v1/tools/search`;
}

async function loadSearchConfig(): Promise<SearchConfig | null> {
  const cfg = await invoke<AiConfig>("load_ai_config");
  const provider = (cfg?.web_search_provider ?? "").trim() as SearchProvider;
  if (!provider) return null;
  if (!SEARCH_PROVIDERS.some((p) => p.id === provider)) return null;

  // DeepSeek 内置搜索复用 LLM 的 Key 和域名 —— 用户不需要再申请任何东西。
  // 这也是为什么它被放在推荐位：零配置成本。
  if (provider === "deepseek") {
    const key = (cfg?.api_key ?? "").trim();
    const baseUrl = (cfg?.base_url ?? "").trim();
    if (!key || !baseUrl) return null;
    return { provider, key, baseUrl };
  }

  const key = (cfg?.web_search_api_key ?? "").trim();
  if (!key) return null;
  return { provider, key };
}

/** 从任意结构里启发式找出「结果数组」：元素需同时含链接和标题/正文之一 */
function findResultArray(data: unknown): Record<string, unknown>[] | null {
  const walk = (node: unknown, depth: number): Record<string, unknown>[] | null => {
    if (!node || depth > 6) return null;
    if (Array.isArray(node)) {
      const objs = node.filter(
        (x): x is Record<string, unknown> => !!x && typeof x === "object"
      );
      if (objs.length === 0) return null;
      const looksLikeResults = objs.filter((o) => {
        const vals = Object.values(o);
        const hasUrl = vals.some(
          (v) => typeof v === "string" && /^https?:\/\//.test(v)
        );
        const hasText = vals.some((v) => typeof v === "string" && v.length > 10);
        return hasUrl && hasText;
      });
      if (looksLikeResults.length > 0) return looksLikeResults;
      for (const o of objs) {
        const found = walk(o, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (typeof node === "object") {
      for (const v of Object.values(node as Record<string, unknown>)) {
        const found = walk(v, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(data, 0);
}

/** 从结果对象里抠出 title / url / 正文，字段名各家不同就靠键名猜测 + 类型兜底 */
function normalize(item: Record<string, unknown>): SearchResult {
  let url = "";
  let title = "";
  let snippet = "";
  for (const [k, v] of Object.entries(item)) {
    if (typeof v !== "string") continue;
    if (!url && /^https?:\/\//.test(v)) url = v;
    else if (!title && /^(title|name|标题)$/i.test(k)) title = v;
    else if (
      !snippet &&
      /^(content|snippet|summary|description|abstract|正文|摘要)/i.test(k)
    )
      snippet = v;
  }
  // 标题没匹配到就用最长的短字符串顶上，正文取剩余里最长的
  if (!title) {
    const cands = Object.values(item)
      .filter((v): v is string => typeof v === "string" && !/^https?:\/\//.test(v))
      .sort((a, b) => b.length - a.length);
    title = cands[0]?.slice(0, 80) ?? "";
    snippet = cands[1]?.slice(0, 400) ?? "";
  }
  if (!snippet) snippet = "";
  return {
    title: title.slice(0, 120),
    url,
    snippet: snippet.slice(0, 500),
  };
}

const TIMEOUT_MS = 15_000;

async function request(
  url: string,
  init: RequestInit & { headers?: Record<string, string> }
): Promise<unknown> {
  // 注意：DOM 的 RequestInit.signal 允许 null，这里显式用 AbortSignal | null 接住，
  // 否则 TS 严格模式下会报「null 不能赋给 AbortSignal | undefined」
  const opts: RequestInit & { signal?: AbortSignal | null } = { ...init };
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    opts.signal = AbortSignal.timeout(TIMEOUT_MS);
  }
  const res = await fetch(url, opts);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 2000) };
  }
}

/**
 * 执行一次联网搜索。未配置返回 { ok: false, error: "未配置..." }——
 * 调用方（aiAgent）会把这句原样交给模型，让它走诚实降级。
 */
export async function webSearch(query: string): Promise<SearchOutcome> {
  const cfg = await loadSearchConfig();
  if (!cfg) {
    return {
      ok: false,
      error:
        "联网搜索未配置：用户在设置里没填搜索 API Key。**但这只代表你查不到新闻、宏观、政策、机构观点**——行情（get_market_quote）和基金净值/表现（get_fund_performance、get_holding_detail）不需要 Key，照样能查。" +
        "所以正确做法是：先用手上这些工具给出**当前事实**（最新价、净值、用户自己的浮亏），再明确说「这些之外的信息我查不到，建议你去 XX 看」。" +
        "禁止两件事：① 用训练知识冒充实时信息；② 把「没有新闻源」说成「我没有任何实时数据源」——后者是事实错误，用户会当场发现。",
    };
  }
  const q = query.trim();
  if (!q) return { ok: false, error: "搜索词为空" };

  try {
    let data: unknown;
    let answer: string | undefined;

    if (cfg.provider === "deepseek") {
      // DeepSeek 自研搜索（2026-10-17 接入）。返回 { results: [{ title, url,
      // summary, snippet, content, date, authority }] }，键名和博查不同但
      // 通用 normalize 能认（summary 优先于 snippet，信息更密）。
      data = await request(deepseekSearchUrl(cfg.baseUrl ?? ""), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.key}`,
        },
        body: JSON.stringify({ query: q, count: 6, need_content: false }),
      });
    } else if (cfg.provider === "bocha") {
      data = await request("https://api.bochaai.com/v1/web-search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.key}`,
        },
        body: JSON.stringify({ query: q, count: 6, summary: true }),
      });
    } else if (cfg.provider === "tavily") {
      data = await request("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: cfg.key,
          query: q,
          max_results: 6,
          search_depth: "basic",
          include_answer: true,
        }),
      });
      const a = (data as { answer?: unknown })?.answer;
      if (typeof a === "string" && a.trim()) answer = a.trim();
    } else {
      data = await request(
        `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=6`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            "X-Subscription-Token": cfg.key,
          },
        }
      );
    }

    const arr = findResultArray(data);
    const results = (arr ?? [])
      .map(normalize)
      .filter((r) => r.url)
      .slice(0, 6);
    if (results.length === 0) {
      return {
        ok: false,
        error: "搜索接口没有返回可用结果。不要编造，明确告诉用户你没查到。",
      };
    }
    return { ok: true, results, answer };
  } catch (e) {
    return {
      ok: false,
      error: `搜索失败：${String(e)}。不要编造，明确告诉用户你没查到。`,
    };
  }
}
