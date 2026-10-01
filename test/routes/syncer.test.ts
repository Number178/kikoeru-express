import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';

describe('syncer 契约', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('GET /syncer 缺参数返回 400', async () => {
    const res = await getJson(app.baseUrl + '/api/syncer');
    assert.equal(res.status, 400);
  });

  it('POST /syncer 未知媒体库返回 500', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/syncer', 'POST', {
      host: 'http://127.0.0.1:1',
      code: 'RJ000001',
      rootFolderName: 'not-exist',
      overwrite: false,
      treeTracks: [],
    });
    assert.equal(res.status, 500);
    assert.equal((res.body as { success?: boolean }).success, false);
  });

  it('GET /syncer/task 返回任务列表', async () => {
    const res = await getJson(app.baseUrl + '/api/syncer/task');
    assert.equal(res.status, 200);
    const body = res.body as { success?: boolean; info?: unknown[] };
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.info));
  });

  it('未知 task 的 get/delete/stop/restart 均 404', async () => {
    const getTask = await getJson(app.baseUrl + '/api/syncer/task?id=no-such-task');
    assert.equal(getTask.status, 404);

    const delTask = await jsonRequest(app.baseUrl + '/api/syncer/task?id=no-such-task', 'DELETE');
    assert.equal(delTask.status, 404);

    const stop = await jsonRequest(app.baseUrl + '/api/syncer/task/stop?id=no-such-task', 'POST', {});
    assert.equal(stop.status, 404);

    const restart = await jsonRequest(app.baseUrl + '/api/syncer/task/restart?id=no-such-task', 'POST', {});
    assert.equal(restart.status, 404);
  });
});
