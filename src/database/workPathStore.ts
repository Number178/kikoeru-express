/**
 * workPathStore.ts —— 作品内文件路径变更后，维护与路径强相关的派生数据。
 *
 * 文件管理（重命名 / 移动 / 修复乱码）会改变文件在作品内的相对路径，但文件内容没变。
 * 如果直接交给 syncWorkTracks 处理，会按「先删后增」分配新 seq，导致：
 *   - 播放进度/播放列表里的旧 hash 失效；
 *   - LUFS / waveform / transcode 缓存变成孤儿；
 *   - AI 翻译任务的 audio_path 指向不存在的文件。
 *
 * 因此这里按「旧路径 → 新路径」的映射原地搬运 t_track.rel_path 与
 * t_translate_task.audio_path：seq 与所有派生缓存保持不变。
 */
import { knex } from './db';

export interface RelPathMapping {
  /** 相对作品目录的旧 POSIX 路径（不含作品目录本身） */
  from: string;
  /** 相对作品目录的新 POSIX 路径 */
  to: string;
}

/** 判断 relPath 是否等于 prefix 或位于 prefix 目录内 */
function matchesPrefix(relPath: string, prefix: string): boolean {
  return relPath === prefix || relPath.startsWith(prefix + '/');
}

/**
 * 把旧路径替换成新路径。
 *
 * mappings 可能同时包含「子项」和「父目录」：例如修复乱码时既重命名了文件夹里的文件，
 * 又重命名了文件夹本身。这里按 from 长度从长到短匹配，保证子项先拿到自己的最终路径；
 * 父目录的映射随后只会命中尚未变化的其它路径。
 */
export function mapRelPath(relPath: string, mappings: RelPathMapping[]): string {
  for (const mapping of mappings) {
    if (!mapping.from || mapping.from === mapping.to) continue;
    if (matchesPrefix(relPath, mapping.from)) {
      return mapping.to + relPath.slice(mapping.from.length);
    }
  }
  return relPath;
}

/** 按 from 长度降序排序，保证更具体的映射优先 */
function sortMappings(mappings: RelPathMapping[]): RelPathMapping[] {
  return mappings
    .filter((m) => m && typeof m.from === 'string' && typeof m.to === 'string' && m.from !== m.to)
    .slice()
    .sort((a, b) => b.from.length - a.from.length);
}

/**
 * 原地更新 t_track.rel_path 与 t_translate_task.audio_path。
 *
 * 注意：调用方必须先完成磁盘上的重命名/移动；任何一步失败都应放弃映射并走
 * `syncWorkTracks` 的全量对账（宁可 hash 漂移，也不能让数据库指向不存在的路径）。
 */
export async function applyWorkRelPathMappings(workId: number, rawMappings: RelPathMapping[]): Promise<number> {
  const mappings = sortMappings(rawMappings);
  if (mappings.length === 0) return 0;

  let changed = 0;

  const trackRows = await knex('t_track')
    .select('id', 'rel_path')
    .where('work_id', '=', workId);
  for (const row of trackRows) {
    const oldRel = String(row.rel_path ?? '');
    const nextRel = mapRelPath(oldRel, mappings);
    if (nextRel !== oldRel) {
      await knex('t_track').where('id', '=', row.id).update({ rel_path: nextRel });
      changed++;
    }
  }

  const taskRows = await knex('t_translate_task')
    .select('id', 'audio_path')
    .where('work_id', '=', workId);
  for (const row of taskRows) {
    const oldRel = String(row.audio_path ?? '');
    const nextRel = mapRelPath(oldRel, mappings);
    if (nextRel !== oldRel) {
      await knex('t_translate_task').where('id', '=', row.id).update({ audio_path: nextRel });
      changed++;
    }
  }

  return changed;
}

/**
 * 删除被删文件对应的 AI 翻译任务。
 *
 * 作品内文件被删除后任务不可能再完成；保留只会让 worker 拿到 404。
 * 返回删除的任务条数。
 */
export async function deleteTranslateTasksUnder(workId: number, rawPrefixes: string[]): Promise<number> {
  const prefixes = rawPrefixes
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .map((p) => p.replace(/\/+$/, ''));
  if (prefixes.length === 0) return 0;

  const rows = await knex('t_translate_task')
    .select('id', 'audio_path')
    .where('work_id', '=', workId);
  const ids: number[] = [];
  for (const row of rows) {
    const rel = String(row.audio_path ?? '');
    if (prefixes.some((prefix) => matchesPrefix(rel, prefix))) ids.push(row.id);
  }
  if (ids.length > 0) {
    await knex('t_translate_task').whereIn('id', ids).delete();
  }
  return ids.length;
}
