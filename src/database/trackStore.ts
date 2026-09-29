/**
 * trackStore.ts —— t_track 表的数据访问层。
 *
 * 设计（见 docs/plans/audio_cache与t_track缓存改造方案.md）:
 *   - track 身份 = (work_id, seq)；hash 字符串 "{workId}/{seq}" 只是外部兼容表示，不入库；
 *   - rel_path 是相对作品目录的 POSIX 路径（作品目录见 t_work.dir，不重复存）；
 *   - seq 由 t_work.track_max_seq 高水位计数器分配，删除不复用；
 *   - 文件内容变化只更新属性并清空派生缓存（lufs / waveform / transcode）。
 *
 * 本模块只依赖 database/db，不反向依赖 filesystem/utils，避免循环依赖。
 */
import * as db from './db';

export interface TrackRow {
  id: number;
  work_id: number;
  seq: number;
  rel_path: string;
  ext: string;
  file_type: string;
  size: number;
  mtime: number;
  duration: number | null;
  duration_probe_mtime: number | null;
  sample_rate: number | null;
  channels: number | null;
  bit_rate: number | null;
  lufs: number | null;
  lufs_updated_at: number | null;
  waveform_path: string | null;
  waveform_format: string | null;
  waveform_resolution: number | null;
  waveform_updated_at: number | null;
  transcode: unknown;
}

export interface NewTrackRow {
  rel_path: string;
  ext: string;
  file_type: string;
  size: number;
  mtime: number;
}

/** 生成外部兼容 hash："{workId}/{seq}" */
export function makeTrackHash(workId: number, seq: number): string {
  return workId + '/' + seq;
}

/** 解析外部 hash；解析失败返回 null */
export function parseTrackHash(hash: string | number): { workId: number; seq: number } | null {
  const m = /^(\d+)\/(\d+)$/.exec(String(hash ?? '').trim());
  if (!m) return null;
  return { workId: Number(m[1]), seq: Number(m[2]) };
}

/** 某作品的全部 track，按 seq 升序 */
export async function getTrackRows(workId: number): Promise<TrackRow[]> {
  const rows = await db.knex('t_track').where('work_id', '=', workId).orderBy('seq', 'asc');
  return rows as TrackRow[];
}

/** 按 (work_id, seq) 精确查询 */
export async function getTrackRow(workId: number, seq: number): Promise<TrackRow | null> {
  const row = await db.knex('t_track').where('work_id', '=', workId).andWhere('seq', '=', seq).first();
  return (row as TrackRow) || null;
}

/** 在事务中按 t_work.track_max_seq 高水位分配 seq 并插入（新增 / 首次 seed 共用） */
export async function allocateAndInsert(workId: number, rows: NewTrackRow[]): Promise<void> {
  if (rows.length === 0) return;
  await db.knex.transaction(async (trx) => {
    const work = await trx('t_work').select('id', 'track_max_seq').where('id', '=', workId).first();
    let maxSeq = work && work.track_max_seq !== null && work.track_max_seq !== undefined
      ? Number(work.track_max_seq)
      : -1;
    for (const r of rows) {
      maxSeq += 1;
      await trx('t_track').insert({
        work_id: workId,
        seq: maxSeq,
        rel_path: r.rel_path,
        ext: r.ext,
        file_type: r.file_type,
        size: r.size,
        mtime: r.mtime,
      });
    }
    await trx('t_work').where('id', '=', workId).update({ track_max_seq: maxSeq });
  });
}

/** 更新文件属性；contentChanged 时清空派生缓存，等待惰性重建 */
export async function updateTrackFileMeta(
  id: number,
  meta: { ext: string; file_type: string; size: number; mtime: number },
  contentChanged: boolean,
): Promise<void> {
  const patch: Record<string, unknown> = {
    ext: meta.ext,
    file_type: meta.file_type,
    size: meta.size,
    mtime: meta.mtime,
  };
  if (contentChanged) {
    patch.duration = null;
    patch.duration_probe_mtime = null;
    patch.lufs = null;
    patch.lufs_updated_at = null;
    patch.waveform_path = null;
    patch.waveform_format = null;
    patch.waveform_resolution = null;
    patch.waveform_updated_at = null;
    patch.transcode = null;
  }
  await db.knex('t_track').where('id', '=', id).update(patch);
}

/** 登记 waveform 文件（相对 audio_cache 的路径）与格式/分辨率 */
export async function updateTrackWaveform(workId: number, seq: number, waveformPath: string, format: string, resolution: number): Promise<void> {
  await db.knex('t_track')
    .where({ work_id: workId, seq })
    .update({
      waveform_path: waveformPath,
      waveform_format: format,
      waveform_resolution: resolution,
      waveform_updated_at: Date.now(),
    });
}

/** 写入 LUFS（原 LUFSCache.loudnorm），并记录更新时间 */
export async function updateTrackLufs(workId: number, seq: number, lufs: number): Promise<void> {
  await db.knex('t_track')
    .where({ work_id: workId, seq })
    .update({ lufs, lufs_updated_at: Date.now() });
}

/**
 * 写入/清除单条 track 的音频时长（D4：时长以 t_track 为准，不再写 t_work.memo）。
 * probeMtime 记录「探测时的文件 mtime」（整数毫秒）：探测失败时 duration 为 null
 * 但 probeMtime 有值，表示该 mtime 版本已尝试过，文件再次变化后才会重试。
 */
export async function updateTrackDuration(id: number, duration: number | null, probeMtime: number | null): Promise<void> {
  await db.knex('t_track').where('id', '=', id).update({
    duration,
    duration_probe_mtime: probeMtime,
  });
}

/** 删除 track 行（文件已从磁盘消失） */
export async function deleteTrackRows(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  await db.knex('t_track').whereIn('id', ids).delete();
}
