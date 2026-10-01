/**
 * config.auth=true 时 auth 路由只在「模块首次加载」时注册 express-jwt 中间件；
 * 因此这里先改 config 再动态 require，单独挂载 auth 路由验证该分支。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { config } from '../../src/config';
import { initDatabase } from '../../src/database/init';
import { getJson, postJson } from '../helpers/http';

config.auth = true;

describe('auth 模块 config.auth=true 时的 JWT 中间件', () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    await initDatabase();
    const authRouter = (await import('../../src/routes/auth')).default;
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('未带 token 访问 GET /me 返回 401', async () => {
    const res = await getJson(baseUrl + '/api/auth/me');
    assert.equal(res.status, 401);
  });

  it('登录后带 token 访问 GET /me 返回用户信息', async () => {
    const login = await postJson(baseUrl + '/api/auth/me', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: 'admin' }),
    });
    assert.equal(login.status, 200);
    const token = (login.body as { token?: string }).token;
    assert.ok(token, '应返回 token');

    const me = await getJson(baseUrl + '/api/auth/me', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(me.status, 200);
    const body = me.body as { user: { name: string; group: string }; auth: boolean };
    assert.equal(body.auth, true);
    assert.equal(body.user.name, 'admin');
    assert.equal(body.user.group, 'administrator');
  });
});
