/**
 * 数据保护（2026-10-19 重设计）。
 *
 * 原设计只有一层：「超 7 天没手动导出 → 首页弹提醒」。用户点不点全看心情，
 * 而且导到同一块盘防不了硬盘故障。这跟真实的丢失场景匹配不上：
 *
 * | 场景 | 概率 | 损失 | 对策 |
 * |---|---|---|---|
 * | 软件写坏 / 误删 / 迁移出错 | 低但真实 | 上次快照之后的新数据 | **本机快照，勤而自动**（每天一份）|
 * | 硬盘整盘故障 / 电脑丢失 | 年化 1-2% | 全部 | **异设备副本，懒但必须换物理设备**（手动导出）|
 *
 * 频次必须跟着场景走：快照可以很勤（DB 才 ~600KB，30 份才 18MB）；
 * 异设备导出不需要勤（真碰上一年一次的事），但必须存到 U 盘/网盘/另一台机器。
 *
 * 实现：app 启动时自动快照（VACUUM INTO，一致且紧凑，边用边拷贝是安全的），
 * 每天最多一份、滚动保留 SNAPSHOT_KEEP 份。失败静默（不打扰用户），只 console.error。
 * 恢复方式：把 ~/MirrorFin/backups 里最近一份改名成 mirrorfin.db 覆盖原文件即可。
 */

import { invoke } from "@tauri-apps/api/core";
import { getDb } from "./db";
import { todayStr } from "./format";

export const SNAPSHOT_KEEP = 30;

/**
 * 启动时自动快照。返回快照路径；今天已快照或失败返回 null。
 * 必须在 fire-and-forget 场景下用，绝不能让它阻塞或弹错。
 */
export async function autoSnapshot(): Promise<string | null> {
  try {
    const t = await invoke<{ dir: string; dest: string; exists: boolean }>(
      "snapshot_target",
      { date: todayStr() }
    );
    if (t.exists) return null; // 今天已经快照过了
    // SQLite 认正斜杠；路径里的单引号按 SQL 规则双写（正常不会有）
    const path = t.dest.replace(/\\/g, "/").replace(/'/g, "''");
    const db = await getDb();
    // VACUUM INTO：一致、紧凑、并发安全（要求目标不存在，上面已挡掉）
    await db.execute(`VACUUM INTO '${path}'`);
    await invoke("prune_snapshots", { keep: SNAPSHOT_KEEP });
    return t.dest;
  } catch (e) {
    // 自动快照失败不该打扰用户（不然比 7 天弹窗还烦），但开发时能在控制台看到
    console.error("[MirrorFin] 自动快照失败:", e);
    return null;
  }
}
