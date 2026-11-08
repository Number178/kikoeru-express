import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, request } from '../helpers/http';

describe('GET /api/caniuse', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('批量查询已支持的能力均为 true', async () => {
    const res = await getJson(app.baseUrl + '/api/caniuse?apiName=waveform,loudnorm_version_2,transcode_version_2,scan_log_delta,playlists,work_files');
    assert.equal(res.status, 200);
    const results = (res.body as { results?: Array<{ apiName: string; supported: boolean }> }).results || [];
    assert.equal(results.length, 6);
    for (const r of results) {
      assert.equal(r.supported, true, r.apiName + ' 应为 true');
    }
  });

  it('未知能力 false；空参数 400', async () => {
    const unknown = await getJson(app.baseUrl + '/api/caniuse?apiName=not-a-real-capability');
    assert.equal(unknown.status, 200);
    assert.equal((unknown.body as { results?: Array<{ supported: boolean }> }).results?.[0]?.supported, false);
    const empty = await getJson(app.baseUrl + '/api/caniuse');
    assert.equal(empty.status, 400);
  });

  it('apiName 只有分隔符/空白时也 400', async () => {
    const res = await getJson(app.baseUrl + '/api/caniuse?apiName=,');
    assert.equal(res.status, 400);
    assert.match((res.body as { error?: string }).error ?? '', /apiName 不能为空/);
  });

  it('GET /api/me 302 到 /api/auth/me', async () => {
    const res = await request(app.baseUrl + '/api/me', { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/api/auth/me');
  });
});
