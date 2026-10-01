import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson } from '../helpers/http';

describe('鉴权矩阵（config.auth=true）', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp({ auth: true }); });
  after(async () => { await app.close(); });

  it('未带 token 访问受保护接口返回 401', async () => {
    const res = await getJson(app.baseUrl + '/api/works');
    assert.equal(res.status, 401);
  });

  it('登录后可访问受保护接口', async () => {
    const login = await postJson(app.baseUrl + '/api/auth/me', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: 'admin' }),
    });
    assert.equal(login.status, 200);
    const token = (login.body as { token?: string }).token;
    assert.ok(token, '应返回 token');

    const res = await getJson(app.baseUrl + '/api/works', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
  });

  it('query 参数 token 也可鉴权（getToken 回退到 req.query.token）', async () => {
    const login = await postJson(app.baseUrl + '/api/auth/me', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: 'admin' }),
    });
    const token = (login.body as { token?: string }).token;
    const res = await getJson(app.baseUrl + '/api/works?token=' + token);
    assert.equal(res.status, 200);
  });

  it('/api/health 免鉴权', async () => {
    const health = await getJson(app.baseUrl + '/api/health');
    assert.equal(health.status, 200);
  });
});
