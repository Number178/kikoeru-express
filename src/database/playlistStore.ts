import path from 'path';
import { knex } from './db';

/**
 * 播放列表数据访问层。
 *
 * 设计约束（见 .ai/plans/播放列表功能改造方案.md）：
 * - 列表只保存作品引用，不保存 track；
 * - 每用户私有；
 * - 列表数量 / 列表内作品数量不设上限；
 * - 同一用户列表名唯一（trim + NFC + 小写后的 name_key）。
 */

export class PlaylistError extends Error {
  status: number;
  extra: Record<string, unknown>;

  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PlaylistError';
    this.status = status;
    this.extra = extra;
  }
}

export interface PlaylistRow {
  id: number;
  user_name: string;
  name: string;
  name_key: string;
  description: string | null;
  cover_file: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  workCount?: number | string;
  coverWorkId?: number | string | null;
  containsWork?: number | string | boolean;
}

export interface PlaylistInput {
  name: string;
  description?: string;
}

/**
 * 展示名保留用户输入的大小写；name_key 用于大小写/NFC 不敏感的重名判断。
 */
export function normalizePlaylistName(raw: unknown): { name: string; nameKey: string } {
  if (typeof raw !== 'string') {
    throw new PlaylistError(400, '播放列表名称不能为空或过长');
  }
  const name = raw.trim().normalize('NFC');
  if (!name || name.length > 64) {
    throw new PlaylistError(400, '播放列表名称不能为空或过长');
  }
  const nameKey = name.toLowerCase();
  if (!nameKey || nameKey.length > 128) {
    throw new PlaylistError(400, '播放列表名称不能为空或过长');
  }
  return { name, nameKey };
}

export function normalizePlaylistDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new PlaylistError(400, '播放列表描述过长');
  }
  const description = raw.trim().normalize('NFC');
  if (description.length > 500) {
    throw new PlaylistError(400, '播放列表描述过长');
  }
  return description;
}

function isUniqueConstraintError(err: unknown): boolean {
  const e = err as { code?: string; errno?: number; message?: string };
  const message = String(e?.message || '');
  return e?.code === 'SQLITE_CONSTRAINT_UNIQUE'
    || e?.code === 'SQLITE_CONSTRAINT'
    || e?.code === 'ER_DUP_ENTRY'
    || e?.errno === 1062
    || /unique constraint failed|duplicate entry/i.test(message);
}

function coverVersion(coverFile: string | null): string | null {
  return coverFile ? path.basename(coverFile) : null;
}

function basePlaylistQuery(username: string) {
  return knex('t_playlist as p')
    .select([
      'p.id',
      'p.user_name',
      'p.name',
      'p.name_key',
      'p.description',
      'p.cover_file',
      'p.created_at',
      'p.updated_at',
      knex.raw(`COALESCE(pc.workCount, 0) AS workCount`),
      knex.raw(`(
        SELECT pw2.work_id FROM r_playlist_work pw2
        WHERE pw2.playlist_id = p.id
        ORDER BY pw2.position ASC, pw2.added_at ASC, pw2.work_id ASC
        LIMIT 1
      ) AS coverWorkId`),
    ])
    .leftJoin(
      knex('r_playlist_work')
        .select('playlist_id')
        .count({ workCount: 'work_id' })
        .groupBy('playlist_id')
        .as('pc'),
      'pc.playlist_id',
      'p.id',
    )
    .where('p.user_name', username);
}

/**
 * 列表查询。
 * workId 存在时额外返回 containsWork（用于「添加到播放列表」弹窗）。
 */
export async function listPlaylists(username: string, workId?: number): Promise<PlaylistRow[]> {
  if (workId !== undefined) {
    const work = await knex('t_work').where({ id: workId }).first('id');
    if (!work) throw new PlaylistError(404, '作品不存在');
  }

  const query = basePlaylistQuery(username);
  if (workId !== undefined) {
    query.select(
      knex.raw(
        'EXISTS (SELECT 1 FROM r_playlist_work pwm WHERE pwm.playlist_id = p.id AND pwm.work_id = ?) AS containsWork',
        [workId],
      ),
    );
  }
  return query.orderBy([
    { column: 'p.updated_at', order: 'desc' },
    { column: 'p.id', order: 'desc' },
  ]) as unknown as Promise<PlaylistRow[]>;
}

export async function getPlaylist(username: string, playlistId: number): Promise<PlaylistRow | null> {
  const row = await basePlaylistQuery(username).where('p.id', playlistId).first();
  return (row as unknown as PlaylistRow) || null;
}

export async function getPlaylistWorks(username: string, playlistId: number): Promise<Record<string, unknown>[]> {
  const playlist = await knex('t_playlist').where({ id: playlistId }).andWhere('user_name', username).first('id');
  if (!playlist) throw new PlaylistError(404, '播放列表不存在');

  // 播放列表作品同样带上当前用户的最近播放历史，客户端才能显示上次播放进度。
  const histroySubQuery = knex('t_play_histroy')
    .select([
      't_play_histroy.work_id',
      't_play_histroy.state AS state',
      't_play_histroy.updated_at AS play_updated_at',
    ])
    .where('t_play_histroy.user_name', username).as('histroy');

  return knex('staticMetadata')
    .select([
      'staticMetadata.*',
      'pw.position AS playlistPosition',
      'pw.added_at AS addedAt',
      'histroy.state',
      'histroy.play_updated_at',
    ])
    .join('r_playlist_work as pw', 'pw.work_id', 'staticMetadata.id')
    .leftJoin(histroySubQuery, 'histroy.work_id', 'staticMetadata.id')
    .where('pw.playlist_id', playlistId)
    .orderBy([
      { column: 'pw.position', order: 'asc' },
      { column: 'pw.added_at', order: 'asc' },
      { column: 'pw.work_id', order: 'asc' },
    ]);
}

export async function createPlaylist(username: string, input: PlaylistInput): Promise<PlaylistRow> {
  const { name, nameKey } = normalizePlaylistName(input.name);
  const description = normalizePlaylistDescription(input.description);

  const existing = await knex('t_playlist').where({ user_name: username, name_key: nameKey }).first('id');
  if (existing) throw new PlaylistError(409, '已有同名播放列表');

  try {
    const [id] = await knex('t_playlist').insert({
      user_name: username,
      name,
      name_key: nameKey,
      description,
      cover_file: null,
    });
    const playlist = await getPlaylist(username, Number(id));
    if (!playlist) throw new PlaylistError(500, '创建播放列表失败');
    return playlist;
  } catch (err) {
    if (err instanceof PlaylistError) throw err;
    if (isUniqueConstraintError(err)) throw new PlaylistError(409, '已有同名播放列表');
    throw err;
  }
}

export async function updatePlaylist(
  username: string,
  playlistId: number,
  patch: { name?: string; description?: string },
): Promise<PlaylistRow> {
  const existing = await knex('t_playlist').where({ id: playlistId }).andWhere('user_name', username).first();
  if (!existing) throw new PlaylistError(404, '播放列表不存在');
  if (patch.name === undefined && patch.description === undefined) {
    throw new PlaylistError(400, '没有需要更新的字段');
  }

  const update: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const { name, nameKey } = normalizePlaylistName(patch.name);
    const conflict = await knex('t_playlist')
      .where({ user_name: username, name_key: nameKey })
      .andWhereNot('id', playlistId)
      .first('id');
    if (conflict) throw new PlaylistError(409, '已有同名播放列表');
    update.name = name;
    update.name_key = nameKey;
  }
  if (patch.description !== undefined) {
    update.description = normalizePlaylistDescription(patch.description);
  }
  update.updated_at = knex.fn.now();

  try {
    await knex('t_playlist').where({ id: playlistId }).andWhere('user_name', username).update(update);
  } catch (err) {
    if (isUniqueConstraintError(err)) throw new PlaylistError(409, '已有同名播放列表');
    throw err;
  }

  const playlist = await getPlaylist(username, playlistId);
  if (!playlist) throw new PlaylistError(404, '播放列表不存在');
  return playlist;
}

/**
 * 删除列表；返回 cover_file 供路由清理自定义封面文件。
 */
export async function deletePlaylist(username: string, playlistId: number): Promise<{ coverFile: string | null }> {
  const existing = await knex('t_playlist').where({ id: playlistId }).andWhere('user_name', username).first();
  if (!existing) throw new PlaylistError(404, '播放列表不存在');
  await knex('t_playlist').where({ id: playlistId }).andWhere('user_name', username).delete();
  return { coverFile: existing.cover_file || null };
}

export async function addWorksToPlaylist(
  username: string,
  playlistId: number,
  rawWorkIds: number[],
): Promise<{ added: number[]; skipped: number[] }> {
  const workIds = Array.from(new Set(rawWorkIds.map((id) => Number(id))));
  if (workIds.length === 0) return { added: [], skipped: [] };

  return knex.transaction(async (trx) => {
    const playlist = await trx('t_playlist').where({ id: playlistId }).andWhere('user_name', username).first('id');
    if (!playlist) throw new PlaylistError(404, '播放列表不存在');

    const found = await trx('t_work').whereIn('id', workIds).pluck('id');
    const foundSet = new Set(found.map((id) => Number(id)));
    const invalidWorkIds = workIds.filter((id) => !foundSet.has(id));
    if (invalidWorkIds.length > 0) {
      throw new PlaylistError(400, '作品不存在', { invalidWorkIds });
    }

    const existing = await trx('r_playlist_work')
      .where({ playlist_id: playlistId })
      .whereIn('work_id', workIds)
      .pluck('work_id');
    const existingSet = new Set(existing.map((id) => Number(id)));
    const added = workIds.filter((id) => !existingSet.has(id));
    const skipped = workIds.filter((id) => existingSet.has(id));

    if (added.length > 0) {
      const maxRow = await trx('r_playlist_work')
        .where({ playlist_id: playlistId })
        .max({ maxPosition: 'position' })
        .first();
      let nextPosition = Number(maxRow?.maxPosition ?? -1) + 1;
      await trx('r_playlist_work').insert(added.map((workId) => ({
        playlist_id: playlistId,
        work_id: workId,
        position: nextPosition++,
      })));
      await trx('t_playlist').where({ id: playlistId }).andWhere('user_name', username).update({
        updated_at: trx.fn.now(),
      });
    }

    return { added, skipped };
  });
}

export async function removeWorkFromPlaylist(username: string, playlistId: number, workId: number): Promise<boolean> {
  return knex.transaction(async (trx) => {
    const playlist = await trx('t_playlist').where({ id: playlistId }).andWhere('user_name', username).first('id');
    if (!playlist) throw new PlaylistError(404, '播放列表不存在');

    const removed = await trx('r_playlist_work')
      .where({ playlist_id: playlistId, work_id: workId })
      .delete();
    if (Number(removed) > 0) {
      await trx('t_playlist').where({ id: playlistId }).andWhere('user_name', username).update({
        updated_at: trx.fn.now(),
      });
    }
    return Number(removed) > 0;
  });
}

export async function reorderPlaylistWorks(
  username: string,
  playlistId: number,
  orderedWorkIds: number[],
): Promise<void> {
  const ids = orderedWorkIds.map((id) => Number(id));
  if (new Set(ids).size !== ids.length) {
    throw new PlaylistError(409, '排序列表与当前作品不一致');
  }

  await knex.transaction(async (trx) => {
    const playlist = await trx('t_playlist').where({ id: playlistId }).andWhere('user_name', username).first('id');
    if (!playlist) throw new PlaylistError(404, '播放列表不存在');

    const current = await trx('r_playlist_work')
      .where({ playlist_id: playlistId })
      .orderBy([{ column: 'position', order: 'asc' }, { column: 'added_at', order: 'asc' }, { column: 'work_id', order: 'asc' }])
      .pluck('work_id');
    const currentIds = current.map((id) => Number(id));
    if (currentIds.length !== ids.length || currentIds.some((id) => !ids.includes(id))) {
      throw new PlaylistError(409, '排序列表与当前作品不一致');
    }

    for (let i = 0; i < ids.length; i++) {
      await trx('r_playlist_work')
        .where({ playlist_id: playlistId, work_id: ids[i] })
        .update({ position: i });
    }
    await trx('t_playlist').where({ id: playlistId }).andWhere('user_name', username).update({
      updated_at: trx.fn.now(),
    });
  });
}

/**
 * 设置/清除自定义封面。返回 oldCoverFile 供路由删除旧文件。
 */
export async function setPlaylistCover(
  username: string,
  playlistId: number,
  coverFile: string | null,
): Promise<{ playlist: PlaylistRow; oldCoverFile: string | null }> {
  const existing = await knex('t_playlist').where({ id: playlistId }).andWhere('user_name', username).first();
  if (!existing) throw new PlaylistError(404, '播放列表不存在');

  await knex('t_playlist').where({ id: playlistId }).andWhere('user_name', username).update({
    cover_file: coverFile,
    updated_at: knex.fn.now(),
  });
  const playlist = await getPlaylist(username, playlistId);
  if (!playlist) throw new PlaylistError(404, '播放列表不存在');
  return { playlist, oldCoverFile: existing.cover_file || null };
}

export async function getPlaylistCover(username: string, playlistId: number): Promise<string | null> {
  const existing = await knex('t_playlist').where({ id: playlistId }).andWhere('user_name', username).first('cover_file');
  if (!existing) throw new PlaylistError(404, '播放列表不存在');
  return existing.cover_file || null;
}

/**
 * 路由层输出结构：不暴露 name_key / cover_file 绝对/相对路径。
 */
export function serializePlaylist(row: PlaylistRow) {
  const coverWorkId = row.coverWorkId === null || row.coverWorkId === undefined
    ? null
    : Number(row.coverWorkId);
  const coverFile = row.cover_file || null;
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description || '',
    workCount: Number(row.workCount || 0),
    coverWorkId,
    coverType: coverFile ? 'custom' : (coverWorkId === null ? 'none' : 'work'),
    coverVersion: coverVersion(coverFile),
  };
}
