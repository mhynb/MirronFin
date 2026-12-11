/**
 * 长期档案（「AI 记得的事」）—— 2026-10-17 新增。
 *
 * 为什么需要：原有记忆只有 ai_history.json（自动沉淀的复盘结论+建议），
 * 那是**机器算出来的**东西。但用户亲口说过的稳定设定（"人情支出是转给父母
 * 补贴家用的"、"我的风险偏好偏保守"）没有任何地方存，AI 每次都得从零猜，
 * 于是会出现"我明明告诉过你"的断裂感。
 *
 * 设计取舍：
 * - **纯文本一句话一条**，不做 schema。用户写什么就是什么，AI 直接当事实读。
 * - **用户可增可删**，AI 也能通过 remember_fact 工具写（source=ai），
 *   但删永远只能用户删 —— 不让模型悄悄抹掉用户的记忆。
 * - 上限 60 条 / 单条 200 字，注入时会截断，避免把上下文撑爆。
 */

import { invoke } from "@tauri-apps/api/core";
import { todayStr } from "./format";

export interface ProfileFact {
  id: string;
  text: string;
  createdAt: string;
  /** user=用户手动加；ai=对话中 AI 主动记下 */
  source?: "user" | "ai";
}

const MAX_FACTS = 60;
const MAX_TEXT = 200;

export async function loadProfile(): Promise<ProfileFact[]> {
  try {
    const v = await invoke<ProfileFact[]>("load_ai_profile");
    if (!Array.isArray(v)) return [];
    return v
      .filter((f): f is ProfileFact => !!f && typeof f.text === "string")
      .map((f) => ({ ...f, id: String(f.id ?? f.text) }));
  } catch {
    return [];
  }
}

export async function saveProfile(facts: ProfileFact[]): Promise<void> {
  await invoke("save_ai_profile", { payload: facts.slice(-MAX_FACTS) });
}

const norm = (s: string) =>
  s
    .replace(/\s+/g, "")
    .replace(/[。．.，,；;：:！!？?]/g, "")
    .toLowerCase();

/**
 * 新增一条事实。归一化后重复的直接跳过（避免 AI 反复记同一件事）。
 * 传 existing 可以省一次磁盘读——调用方手上已有列表时用它。
 */
export async function addProfileFact(
  text: string,
  source: "user" | "ai" = "user",
  existing?: ProfileFact[]
): Promise<{ facts: ProfileFact[]; added: boolean }> {
  const t = text.trim().slice(0, MAX_TEXT);
  const list = existing ?? (await loadProfile());
  if (!t) return { facts: list, added: false };
  if (list.some((f) => norm(f.text) === norm(t))) {
    return { facts: list, added: false };
  }
  const fact: ProfileFact = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    text: t,
    createdAt: todayStr(),
    source,
  };
  const facts = [...list, fact];
  await saveProfile(facts);
  return { facts, added: true };
}

export async function removeProfileFact(
  id: string,
  existing?: ProfileFact[]
): Promise<ProfileFact[]> {
  const list = existing ?? (await loadProfile());
  const facts = list.filter((f) => f.id !== id);
  await saveProfile(facts);
  return facts;
}

/** 注入 prompt 的长期档案块；空档案返回空串（不占上下文） */
export function buildProfileBlock(facts: ProfileFact[]): string {
  const items = facts
    .map((f) => f.text.trim())
    .filter(Boolean)
    .slice(-MAX_FACTS);
  if (items.length === 0) return "";
  return (
    "【关于我 · 长期设定】（用户亲口说过的，直接当已知事实用，不要再猜或反问）\n" +
    items.map((t) => `- ${t}`).join("\n") +
    "\n\n"
  );
}
