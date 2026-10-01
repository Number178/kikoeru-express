import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { jsonRequest } from '../helpers/http';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { openlistMock } from '../helpers/openlistMock';

describe('browse openlist（本地 mock）', () => {
  let app: TestApp;
  let mock: MockServer;
  before(async () => { app = await startTestApp(); mock = await startMockServer(openlistMock); });
  after(async () => { await mock.close(); await app.close(); });

  it('POST /browse/openlist 只返回目录', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/openlist', 'POST', {
      url: mock.url, username: 'u', password: 'p', path: '/',
    });
    assert.equal(res.status, 200);
    const body = res.body as { path: string; parent: string | null; home: string; entries: Array<{ name: string; path: string }> };
    assert.equal(body.path, '/');
    assert.equal(body.parent, null);
    assert.equal(body.home, '/');
    assert.deepEqual(body.entries.map((e) => e.name), ['folder-a']);
    assert.equal(body.entries[0].path, '/folder-a');
  });

  it('POST /browse/check openlist 成功与路径不存在', async () => {
    const ok = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', {
      mode: 'openlist', url: mock.url, username: 'u', password: 'p', path: '/',
    });
    assert.equal((ok.body as { ok?: boolean }).ok, true);

    const missing = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', {
      mode: 'openlist', url: mock.url, username: 'u', password: 'p', path: '/missing',
    });
    assert.equal((missing.body as { ok?: boolean }).ok, false);
  });

  it('POST /browse/openlist 登录失败 400', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/openlist', 'POST', {
      url: mock.url, username: 'bad', password: 'p', path: '/',
    });
    assert.equal(res.status, 400);
  });
});
