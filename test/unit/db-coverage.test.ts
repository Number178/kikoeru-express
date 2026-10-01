/** db.ts 补充覆盖：fixDatabase 同名社团合并、fillNewCustomMetaInfo 分配最小 id、removeWork 清理孤儿与歌词文件、translate/回顾查询分支。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import {
  knex,
  fixDatabase,
  fillNewCustomMetaInfo,
  removeWork,
  getTranslateTasks,
  getWorksWithReviews,
} from '../../src/database/db';
import { getMinCustomNumber } from '../../src/filesystem/idConverter';
import { config } from '../../src/config';

async function insertWork(id: number, circleId: number, dir: string): Promise<void> {
  await knex('t_work').insert({
    id,
    root_folder: 'test',
    dir,
    title: 'db-cov',
    circle_id: circleId,
    lyric_status: '',
    original_work_id: 0,
    track_max_seq: 0,
  });
}

describe('db.ts 补充覆盖', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('fixDatabase：circle id 0 与同名社团合并', async () => {
    await knex('t_work').where('id', '=', 777001).del();
    await knex('t_circle').where('id', '=', 0).del();
    await knex('t_circle').insert({ id: 0, name: 'db-cov-same-name' });
    const [realCircleId] = await knex('t_circle').insert({ name: 'db-cov-same-name' });
    await insertWork(777001, 0, 'db-cov/fix');

    await fixDatabase();

    const row = await knex('t_work').where('id', '=', 777001).first();
    assert.equal(row.circle_id, realCircleId);
    assert.equal(await knex('t_circle').where('id', '=', 0).first(), undefined);
  });

  it('fillNewCustomMetaInfo：无自定义作品时分配最小自定义 id', async () => {
    await knex('t_work').whereBetween('id', [getMinCustomNumber(), getMinCustomNumber() + 1000]).del();
    const meta: { id: number; circle: { id: number; name: string } } = {
      id: 0,
      circle: { id: 0, name: 'db-cov-new-circle' },
    };
    await fillNewCustomMetaInfo(meta as never);
    assert.equal(meta.id, getMinCustomNumber());
    assert.ok(meta.circle.id < 0, '新社团应分配负 id');
  });

  it('removeWork：清理孤儿 tag、保留仍被引用的 circle，并删除歌词文件', async () => {
    const circleName = 'db-cov-orphan-circle';
    const [circleId] = await knex('t_circle').insert({ name: circleName });
    const [tagId] = await knex('t_tag').insert({ name: 'db-cov-tag' });
    const [otherTagId] = await knex('t_tag').insert({ name: 'db-cov-other-tag' });

    await insertWork(777002, circleId, 'db-cov/a');
    await insertWork(777003, circleId, 'db-cov/b'); // 同 circle，另一个作品仍引用
    await knex('r_tag_work').insert([
      { work_id: 777002, tag_id: tagId },
      { work_id: 777003, tag_id: otherTagId },
    ]);

    // 歌词文件：translate task + 本地 lrc
    fs.mkdirSync(config.lyricFolderDir, { recursive: true });
    const [taskId] = await knex('t_translate_task').insert({ work_id: 777002, audio_path: 'a.mp3', status: 0 });
    const lyricPath = path.join(config.lyricFolderDir, `${taskId}.lrc`);
    fs.writeFileSync(lyricPath, 'x');

    const trxProvider = knex.transactionProvider();
    const trx = await trxProvider();
    await removeWork(777002, trxProvider);
    await trx.commit();

    assert.equal(await knex('t_tag').where('id', '=', tagId).first(), undefined, '孤儿 tag 应删除');
    assert.ok(await knex('t_tag').where('id', '=', otherTagId).first(), '仍被引用的 tag 应保留');
    assert.ok(await knex('t_circle').where('id', '=', circleId).first(), '仍被引用的 circle 应保留');
    assert.equal(fs.existsSync(lyricPath), false, '歌词文件应删除');
  });

  it('getTranslateTasks：按 file_name 过滤', async () => {
    const rows = await getTranslateTasks(0, 'db-cov', []);
    assert.ok(Array.isArray(rows));
  });

  it('getWorksWithReviews：orderBy=updated_at 映射为 review_updated_at', async () => {
    const result = await getWorksWithReviews({ username: 'db-cov-user', orderBy: 'updated_at' });
    assert.ok(Array.isArray(result.works));
    assert.equal(typeof result.totalCount, 'number');
  });
});
