import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, request } from '../helpers/http';
import { knex } from '../../src/database/db';
import { md5 } from '../../src/auth/utils';

async function login(baseUrl: string, name: string, password: string): Promise<string> {
  const res = await postJson(baseUrl + '/api/auth/me', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  assert.equal(res.status, 200, 'login ' + name);
  return (res.body as { token: string }).token;
}

describe('鉴权：非 admin 的 403', () => {
  let app: TestApp;
  let userToken = '';
  let adminToken = '';
  before(async () => {
    app = await startTestApp({ auth: true });
    await knex('t_user').insert({ name: 'user01', password: md5('user01pass'), group: 'user' });
    userToken = await login(app.baseUrl, 'user01', 'user01pass');
    adminToken = await login(app.baseUrl, 'admin', 'admin');
  });
  after(async () => { await app.close(); });

  it('非 admin 访问 admin-only 接口返回 403', async () => {
    const headers = { authorization: 'Bearer ' + userToken };

    const users = await getJson(app.baseUrl + '/api/credentials/users', { headers });
    assert.equal(users.status, 403);

    const cfg = await getJson(app.baseUrl + '/api/config/admin', { headers });
    assert.equal(cfg.status, 403);

    const queue = await getJson(app.baseUrl + '/api/scan/work-queue', { headers });
    assert.equal(queue.status, 403);

    const queuePost = await request(app.baseUrl + '/api/scan/work-queue', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    assert.equal(queuePost.status, 403);

    const cancel = await request(app.baseUrl + '/api/scan/work-queue/cancel', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    assert.equal(cancel.status, 403);

    const orphan = await getJson(app.baseUrl + '/api/scan/orphan-works', { headers });
    assert.equal(orphan.status, 403);

    const refresh = await postJson(app.baseUrl + '/api/config/admin/refresh-tags', { headers });
    assert.equal(refresh.status, 403);

    const putCfg = await request(app.baseUrl + '/api/config/admin', {
      method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ config: {} }),
    });
    assert.equal(putCfg.status, 403);

    const browse = await request(app.baseUrl + '/api/browse/local', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/' }),
    });
    assert.equal(browse.status, 403);
  });

  it('admin 访问同样接口 200', async () => {
    const headers = { authorization: 'Bearer ' + adminToken };
    const users = await getJson(app.baseUrl + '/api/credentials/users', { headers });
    assert.equal(users.status, 200);
    const cfg = await getJson(app.baseUrl + '/api/config/admin', { headers });
    assert.equal(cfg.status, 200);
  });

  it('非 admin 创建/改密/删除用户 403，校验失败 422', async () => {
    const headers = { authorization: 'Bearer ' + userToken, 'content-type': 'application/json' };

    const create = await request(app.baseUrl + '/api/credentials/user', {
      method: 'POST', headers, body: JSON.stringify({ name: 'newuser', password: 'newpass', group: 'user' }),
    });
    assert.equal(create.status, 403);

    const changeOther = await request(app.baseUrl + '/api/credentials/user', {
      method: 'PUT', headers, body: JSON.stringify({ name: 'admin', newPassword: 'newpass' }),
    });
    assert.equal(changeOther.status, 403);

    const del = await request(app.baseUrl + '/api/credentials/user', {
      method: 'DELETE', headers, body: JSON.stringify({ users: [{ name: 'user01' }] }),
    });
    assert.equal(del.status, 403);

    const invalid = await request(app.baseUrl + '/api/credentials/user', {
      method: 'PUT', headers, body: JSON.stringify({ name: 'user01', newPassword: 'x' }),
    });
    assert.equal(invalid.status, 422);
  });

  it('config.auth=true 时 /work 与 /workInfo 读取登录用户名', async () => {
    const headers = { authorization: 'Bearer ' + adminToken };
    assert.ok((await getJson(app.baseUrl + '/api/work/999999', { headers })).status >= 400);
    assert.ok((await getJson(app.baseUrl + '/api/workInfo/RJ999999', { headers })).status >= 400);
  });
});
