import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('metadata 边界分支', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('未知作品详情/workInfo 走错误中间件返回 500（当前实现）', async () => {
    const work = await getJson(app.baseUrl + '/api/work/999999');
    assert.equal(work.status, 500);

    const byCode = await getJson(app.baseUrl + '/api/workInfo/RJ999999');
    assert.equal(byCode.status, 500);
  });

  it('circle works 支持 order/sort/pagination', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'OrderWork', duration: 2 });
    const res = await getJson(app.baseUrl + '/api/circles/' + seeded.circleId + '/works?order=id&sort=asc&page=1');
    assert.equal(res.status, 200);
    const body = res.body as { works?: unknown[]; pagination?: { currentPage?: number; totalCount?: number } };
    assert.equal(body.pagination?.currentPage, 1);
    assert.ok((body.pagination?.totalCount || 0) >= 1);
  });

  it('高级搜索 keyword 非法 JSON 时 500', async () => {
    const res = await getJson(app.baseUrl + '/api/search?isAdvance=1&keyword=not-json');
    assert.equal(res.status, 500);
  });

  it('POST /work/scan 未知作品 500', async () => {
    const res = await postJson(app.baseUrl + '/api/work/scan/999999');
    assert.equal(res.status, 500);
  });

  it('GET /circles、/tags、/vas 聚合列表与未知 tag 404', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'LabelWork', duration: 2 });
    for (const field of ['circles', 'tags', 'vas']) {
      const list = await getJson(app.baseUrl + '/api/' + field + '/');
      assert.equal(list.status, 200, field + ' 列表应 200');
      assert.ok(Array.isArray(list.body), field + ' 应返回数组');
    }

    const tag = await getJson(app.baseUrl + '/api/tags/999999');
    assert.equal(tag.status, 404);
    assert.ok(seeded.workId > 0);
  });

  it('关键词为 RJ 编号或纯数字时进入编号搜索分支', async () => {
    const withPrefix = await getJson(app.baseUrl + '/api/search?keyword=RJ123456');
    assert.equal(withPrefix.status, 200);
    assert.ok(Array.isArray((withPrefix.body as { works?: unknown[] }).works));

    const numeric = await getJson(app.baseUrl + '/api/search?keyword=123456');
    assert.equal(numeric.status, 200);
    assert.ok(Array.isArray((numeric.body as { works?: unknown[] }).works));
  });
});
