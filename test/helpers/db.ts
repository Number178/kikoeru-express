/** 直接向临时数据库写入 t_work / t_track 种子数据。 */
import { knex } from '../../src/database/db';

export interface SeededTrack {
  workId: number;
  seq: number;
  relPath: string;
  duration: number;
  circleId: number;
}

export async function seedWorkWithTrack(input: {
  workDir: string;
  relPath: string;
  ext: string;
  duration: number;
  title?: string;
  /** 作品所属媒体库名，默认 'test'；可传不存在的名字以覆盖“找不到文件夹”分支 */
  rootFolder?: string;
}): Promise<SeededTrack> {
  const [circleId] = await knex('t_circle').insert({ name: 'test-circle-' + Date.now().toString(36) });
  const [workId] = await knex('t_work').insert({
    root_folder: input.rootFolder ?? 'test',
    dir: input.workDir,
    title: input.title ?? 'test work',
    circle_id: circleId,
    lyric_status: '',
    original_work_id: 0,
    track_max_seq: 0,
  });
  // 与真实数据一致：没有原始作品的作品应指向自身，否则聚合搜索会把所有测试作品当成同一原始作品
  await knex('t_work').where('id', '=', workId).update({ original_work_id: workId });
  const seq = 0;
  await knex('t_track').insert({
    work_id: workId,
    seq,
    rel_path: input.relPath,
    ext: input.ext,
    file_type: 'audio',
    size: 0,
    mtime: 0,
    duration: input.duration,
  });
  return { workId, seq, relPath: input.relPath, duration: input.duration, circleId };
}

/** 给已存在的作品追加一条 track（如歌词文件） */
export async function seedTrackRow(input: {
  workId: number;
  seq: number;
  relPath: string;
  ext: string;
  fileType: string;
  duration?: number | null;
}): Promise<void> {
  await knex('t_track').insert({
    work_id: input.workId,
    seq: input.seq,
    rel_path: input.relPath,
    ext: input.ext,
    file_type: input.fileType,
    size: 0,
    mtime: 0,
    duration: input.duration ?? null,
  });
}

export async function getTrackLufs(workId: number, seq: number): Promise<number | null> {
  const row = await knex('t_track').select('lufs').where({ work_id: workId, seq }).first();
  return row ? (row.lufs ?? null) : null;
}

export async function resetTrackDerived(workId: number, seq: number): Promise<void> {
  await knex('t_track').where({ work_id: workId, seq }).update({
    lufs: null,
    waveform_path: null,
    waveform_format: null,
    waveform_resolution: null,
  });
}
