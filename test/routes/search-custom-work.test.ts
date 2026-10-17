/**
 * 回归：自定义作品(CC)的 original_work_id 必须指向自身。
 *
 * 旧数据/旧代码把它写成 0，advanceSearch 会按 original_work_id 扩展「同一原始作品」，
 * 于是命中一个 CC 作品的搜索会把全部 CC 作品一起返回——客户端（iOS）的聚合搜索
 * 因此表现为「自定义作品 / 自定义标签、声优搜索失效」。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson } from '../helpers/http';
import { knex } from '../../src/database/db';
import { codeToIdNumber } from '../../src/filesystem/idConverter';

async function insertCustomWork(code: string, title: string): Promise<{ id: number; tagId: number }> {
  const id = codeToIdNumber(code);
  const [circleId] = await knex('t_circle').insert({ name: 'custom-circle-' + code });
  await knex('t_work').insert({
    id,
    root_folder: 'test',
    dir: 'custom/' + code,
    title,
    circle_id: circleId,
    lyric_status: '',
    original_work_id: id,
    track_max_seq: 0,
  });
  const [tagId] = await knex('t_tag').insert({ name: 'custom-tag-' + code });
  await knex('r_tag_work').insert({ tag_id: tagId, work_id: id });
  return { id, tagId };
}

describe('高级搜索：自定义作品按标签筛选', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('命中一个 CC 作品的标签不会把其他 CC 作品一起返回', async () => {
    const workA = await insertCustomWork('CC000101', 'Custom A');
    const workB = await insertCustomWork('CC000102', 'Custom B');

    const conditions = [{ t: 3, d: String(workA.tagId) }];
    const url = app.baseUrl + '/api/search?isAdvance=1&keyword=' + encodeURIComponent(JSON.stringify(conditions));
    const res = await getJson(url);
    assert.equal(res.status, 200);

    const ids = (res.body as { works: Array<{ id: number | string }> }).works.map((work) => Number(work.id));
    assert.deepEqual(ids, [workA.id], '只应返回标签命中的 CC 作品');
    assert.ok(!ids.includes(workB.id), '不应把无关 CC 作品一起返回');
  });
});
