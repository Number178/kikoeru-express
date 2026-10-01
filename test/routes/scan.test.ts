import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson } from '../helpers/http';

describe('scan 队列状态接口', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('GET /scan/work-queue 返回队列状态', async () => {
    const res = await getJson(app.baseUrl + '/api/scan/work-queue');
    assert.equal(res.status, 200);
    assert.equal(typeof res.body, 'object');
  });

  it('GET /scan/orphan-works 返回统计', async () => {
    const res = await getJson(app.baseUrl + '/api/scan/orphan-works');
    assert.equal(res.status, 200);
    const body = res.body as { total: number; libraries: unknown[] };
    assert.equal(typeof body.total, 'number');
    assert.ok(Array.isArray(body.libraries));
  });

  it('POST /scan/work-queue 入队并按范围限定', async () => {
    const enqueue = await postJson(app.baseUrl + '/api/scan/work-queue', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootFolders: ['test'] }),
    });
    assert.equal(enqueue.status, 200);
    assert.equal(typeof enqueue.body, 'object');
  });

  it('POST /scan/work-queue/cancel 幂等返回', async () => {
    const res = await postJson(app.baseUrl + '/api/scan/work-queue/cancel');
    assert.equal(res.status, 200);
  });
});
