import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { knex } from '../../src/database/db';
import { idNumberToCode } from '../../src/filesystem/idConverter';

const ffmpegAvailable = hasFfmpeg();

async function attachTagAndVa(workId: number): Promise<{ tagId: number; vaId: string }> {
  const [tagId] = await knex('t_tag').insert({ name: 'branch-tag-' + workId });
  await knex('r_tag_work').insert({ tag_id: tagId, work_id: workId });
  const vaId = 'va-' + workId;
  await knex('t_va').insert({ id: vaId, name: 'branch-va-' + workId });
  await knex('r_va_work').insert({ va_id: vaId, work_id: workId });
  return { tagId, vaId };
}

describe('search / works 查询分支', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('/works 覆盖全部 order 与 nsfw/lyric 组合', async () => {
    await seedWorkWithTrack({ ...createSineWav(2), title: 'BranchWork', duration: 2 });
    const orders = ['release', 'rating', 'dl_count', 'price', 'rate_average_2dp', 'review_count', 'id', 'created_at', 'random', 'betterRandom', 'total_duration'];
    for (const order of orders) {
      const res = await getJson(app.baseUrl + '/api/works?order=' + order + '&sort=asc&nsfw=0&lyric=');
      assert.equal(res.status, 200, 'order=' + order);
      assert.ok(Array.isArray((res.body as { works?: unknown[] }).works));
    }
    for (const nsfw of [0, 1, 2]) {
      const res = await getJson(app.baseUrl + '/api/works?nsfw=' + nsfw);
      assert.equal(res.status, 200, 'nsfw=' + nsfw);
    }
    const like = await getJson(app.baseUrl + '/api/search?keyword=BranchWork&lyric=local');
    assert.equal(like.status, 200);
  });

  it('高级搜索覆盖 FUZZY / CODE / CIRCLE / VA / TAG', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'AdvanceUnique', duration: 2 });
    const { tagId, vaId } = await attachTagAndVa(seeded.workId);
    const code = idNumberToCode(seeded.workId);

    const conditionSets: Array<Array<{ t: number; d: string }>> = [
      [{ t: 1, d: 'AdvanceUnique' }],
      [{ t: 5, d: code }],
      [{ t: 4, d: String(seeded.circleId) }],
      [{ t: 2, d: vaId }],
      [{ t: 3, d: String(tagId) }],
      [{ t: 1, d: 'AdvanceUnique' }, { t: 4, d: String(seeded.circleId) }],
    ];
    for (const conditions of conditionSets) {
      const url = app.baseUrl + '/api/search?isAdvance=1&keyword=' + encodeURIComponent(JSON.stringify(conditions));
      const res = await getJson(url);
      assert.equal(res.status, 200, JSON.stringify(conditions));
      assert.ok(Array.isArray((res.body as { works?: unknown[] }).works));
    }
  });
});
