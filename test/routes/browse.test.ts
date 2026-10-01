import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { jsonRequest } from '../helpers/http';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

describe('browse 目录浏览', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('POST /browse/local 列出目录', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/local', 'POST', { path: TEST_MEDIA_ROOT });
    assert.equal(res.status, 200);
    const body = res.body as { path: string; entries: Array<{ name: string; path: string }>; home: string };
    assert.equal(body.path, path.resolve(TEST_MEDIA_ROOT));
    assert.ok(Array.isArray(body.entries));
    assert.equal(typeof body.home, 'string');
  });

  it('POST /browse/local 路径不存在时回退主目录', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/local', 'POST', { path: '/definitely/not/exist/kikoeru-test' });
    assert.equal(res.status, 200);
    const body = res.body as { notice?: string | null };
    assert.ok(typeof body.notice === 'string' && body.notice.length > 0, '应带 notice 回退提示');
  });

  it('POST /browse/check 本地目录校验', async () => {
    const ok = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', { mode: 'local', path: TEST_MEDIA_ROOT });
    assert.equal((ok.body as { ok?: boolean }).ok, true);

    const missing = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', { mode: 'local', path: '/definitely/not/exist' });
    assert.equal((missing.body as { ok?: boolean }).ok, false);

    const empty = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', { mode: 'local' });
    assert.equal((empty.body as { ok?: boolean }).ok, false);
  });

  it('POST /browse/check openlist 缺 url 返回 ok:false', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', { mode: 'openlist', path: '/' });
    assert.equal((res.body as { ok?: boolean }).ok, false);
  });

  it('POST /browse/openlist 缺 url 返回 400', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/openlist', 'POST', {});
    assert.equal(res.status, 400);
  });
});
