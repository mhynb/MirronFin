/**
 * 待确认申购的自动补全（2026-10-19「按金额记」配套）。
 *
 * 场景：用户只记得"我花了 2000 买了这只基金"，份额要等净值公布才知道。
 * 录入时若能查到申购日的净值就直接折算；查不到（当天买、QDII 净值晚 1-2 天）
 * 就先存成 pending=1，等净值出来后在这里自动补上——用户不用再回来填。
 *
 * 为什么自动而不是让用户点：这件事没有任何需要人判断的地方
 * （金额已知、净值公开、份额=金额/净值），让用户点一下纯属把系统的活推给人。
 * 唯一的不确定是申购费，默认按 0 处理（C 类份额通常是 0）；
 * 如果偏差明显，用户可以在持仓页删掉这笔重记。
 */

import { fillInvestmentTxn, listAssets, listPendingBuys } from "./db";
import { navForPurchase } from "./market";

/** 返回这次补全了几笔 */
export async function resolvePendingBuys(): Promise<number> {
  try {
    const pending = await listPendingBuys();
    if (pending.length === 0) return 0;
    const assets = await listAssets();
    let filled = 0;
    for (const t of pending) {
      const asset = assets.find((a) => a.id === t.asset_id);
      if (!asset) continue;
      const hit = await navForPurchase(asset, t.date);
      if (!hit || !Number.isFinite(hit.nav) || hit.nav <= 0) continue;
      const shares = Math.round((t.amount / hit.nav) * 100) / 100;
      if (shares <= 0) continue;
      await fillInvestmentTxn(t.id, shares, hit.nav);
      filled++;
    }
    return filled;
  } catch (e) {
    console.error("[MirrorFin] 补全待确认申购失败:", e);
    return 0;
  }
}
