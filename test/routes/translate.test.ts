import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();
const EMPTY_STATUS = encodeURIComponent('[]');

describe('translate 翻译任务契约', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('GET /lyric/translate 校验与空列表', async () => {
    const missingStatus = await getJson(app.baseUrl + '/api/lyric/translate?page=1');
    assert.equal(missingStatus.status, 400);

    const list = await getJson(app.baseUrl + '/api/lyric/translate?page=1&status=' + EMPTY_STATUS);
    assert.equal(list.status, 200);
    const body = list.body as { tasks?: unknown[]; pagination?: { totalCount?: number } };
    assert.ok(Array.isArray(body.tasks));
    assert.equal(typeof body.pagination?.totalCount, 'number');
  });

  it('PUT 创建任务 -> 列表可见 -> get -> redo -> delete', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'TranslateWork', duration: 2 });

    const created = await jsonRequest(app.baseUrl + '/api/lyric/translate/' + seeded.workId + '/0', 'PUT', {});
    assert.equal(created.status, 200);
    const taskId = (created.body as { id?: number }).id;
    assert.ok(typeof taskId === 'number', '应返回任务 id');

    const list = await getJson(app.baseUrl + '/api/lyric/translate?page=-1&work_id=' + seeded.workId + '&status=' + EMPTY_STATUS);
    assert.equal(list.status, 200);
    assert.ok(((list.body as { tasks?: unknown[] }).tasks || []).length >= 1);

    const got = await getJson(app.baseUrl + '/api/lyric/translate/get?id=' + taskId + '&secret=none');
    assert.equal(got.status, 200);

    const redo = await jsonRequest(app.baseUrl + '/api/lyric/translate/redo/' + taskId, 'POST', {});
    assert.equal(redo.status, 200);
    assert.equal(typeof (redo.body as { counts?: number }).counts, 'number');

    const del = await jsonRequest(app.baseUrl + '/api/lyric/translate/' + taskId, 'DELETE', {});
    assert.equal(del.status, 200);
    assert.equal((del.body as { result?: string }).result, 'success');
  });

  it('POST /lyric/translate/acquire 无待认领任务时 404', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/lyric/translate/acquire', 'POST', { worker_name: 'worker-1' });
    assert.equal(res.status, 404);
  });
});
