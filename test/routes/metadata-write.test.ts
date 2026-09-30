import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('metadata 写操作与 circle/tag/va', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('circle 详情、按 circle 取作品、列表', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'CircleWork', duration: 2 });

    const detail = await getJson(app.baseUrl + '/api/circles/' + seeded.circleId);
    assert.equal(detail.status, 200);
    assert.equal(typeof (detail.body as { name?: string }).name, 'string');

    const works = await getJson(app.baseUrl + '/api/circles/' + seeded.circleId + '/works');
    assert.equal(works.status, 200);
    assert.ok(((works.body as { pagination?: { totalCount?: number } }).pagination?.totalCount || 0) >= 1);

    const list = await getJson(app.baseUrl + '/api/circles/');
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body));
  });

  it('未知 tag 返回 404', async () => {
    const res = await getJson(app.baseUrl + '/api/tags/999999');
    assert.equal(res.status, 404);
  });

  it('POST /uncensor/tags 返回 finished', async () => {
    const res = await postJson(app.baseUrl + '/api/uncensor/tags');
    assert.equal(res.status, 200);
    assert.equal((res.body as { result?: string }).result, 'finished');
  });

  it('POST /work/scan/:id 轻量重扫', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'ScanWrite', duration: 2 });
    const res = await postJson(app.baseUrl + '/api/work/scan/' + seeded.workId);
    assert.equal(res.status, 200);
    const body = res.body as { memo?: unknown; workScanQueued?: boolean };
    assert.ok(body.memo !== undefined);
    assert.equal(typeof body.workScanQueued, 'boolean');
  });

  it('POST /work/fix/gbk/:id 无乱码时正常返回', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'GbkWork', duration: 2 });
    const res = await postJson(app.baseUrl + '/api/work/fix/gbk/' + seeded.workId);
    assert.equal(res.status, 200);
    assert.ok((res.body as { memo?: unknown }).memo !== undefined);
  });
});
