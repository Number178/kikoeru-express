/** socket 鉴权：config.auth=true 时 jwtAuth 只放行 admin。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { postJson } from '../helpers/http';
import { knex } from '../../src/database/db';
import { md5 } from '../../src/auth/utils';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ioClient = require('socket.io-client');

function tryConnect(port: number, token?: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = ioClient('http://127.0.0.1:' + port, {
      transports: ['websocket'],
      forceNew: true,
      ...(token ? { query: { auth_token: token } } : {}),
    });
    const timer = setTimeout(() => { socket.close(); reject(new Error('connect timeout')); }, 3000);
    socket.on('success', () => { clearTimeout(timer); socket.close(); resolve(); });
    socket.on('error', (err: Error) => { clearTimeout(timer); socket.close(); reject(new Error('rejected: ' + (err && err.message))); });
  });
}

async function login(baseUrl: string, name: string, password: string): Promise<string> {
  const res = await postJson(baseUrl + '/api/auth/me', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  assert.equal(res.status, 200, 'login ' + name);
  return (res.body as { token: string }).token;
}

describe('socket 鉴权（config.auth=true）', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp({ auth: true }); });
  after(async () => { await app.close(); });

  it('admin token 连接成功；非 admin token / 无 token 被拒', async () => {
    const adminToken = await login(app.baseUrl, 'admin', 'admin');
    await tryConnect(app.port, adminToken);

    await knex('t_user').insert({ name: 'sockuser', password: md5('sockpass'), group: 'user' });
    const userToken = await login(app.baseUrl, 'sockuser', 'sockpass');

    await assert.rejects(() => tryConnect(app.port, userToken), /rejected/);
    await assert.rejects(() => tryConnect(app.port), /rejected|timeout/);
  });
});
