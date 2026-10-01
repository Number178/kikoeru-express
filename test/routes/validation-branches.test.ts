import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import * as db from '../../src/database/db';

describe('参数校验与权限分支', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('review 校验 400', async () => {
    assert.equal((await jsonRequest(app.baseUrl + '/api/review', 'PUT', {})).status, 400);
    assert.equal((await getJson(app.baseUrl + '/api/review?filter=invalid')).status, 400);
    assert.equal((await jsonRequest(app.baseUrl + '/api/review', 'DELETE')).status, 400);
  });

  it('histroy 校验 400', async () => {
    const badState = await jsonRequest(app.baseUrl + '/api/histroy', 'PUT', { work_id: 1, state: 'not-object' });
    assert.equal(badState.status, 400);
    const missingWork = await jsonRequest(app.baseUrl + '/api/histroy', 'DELETE', {});
    assert.equal(missingWork.status, 400);
  });

  it('credentials 校验与删除 admin 403', async () => {
    const badGroup = await jsonRequest(app.baseUrl + '/api/credentials/user', 'POST', { name: 'user02', password: 'secret', group: 'admin' });
    assert.equal(badGroup.status, 422);

    const delAdmin = await jsonRequest(app.baseUrl + '/api/credentials/user', 'DELETE', { users: [{ name: 'admin' }] });
    assert.equal(delAdmin.status, 403);

    // 注意：handler 的 catch 匹配 '用户名错误.'，而 db 抛的是 '用户名或密码错误.'，未命中 → 走 next(err) 返回 500
    const putUnknown = await jsonRequest(app.baseUrl + '/api/credentials/user', 'PUT', { name: 'nobody', newPassword: 'secret' });
    assert.equal(putUnknown.status, 500);
  });

  it('credentials 修改密码命中「用户名错误」时 403', async () => {
    const original = db.updateUserPassword;
    (db as unknown as { updateUserPassword: unknown }).updateUserPassword = async (): Promise<void> => {
      throw new Error('用户名错误.');
    };
    try {
      const res = await jsonRequest(app.baseUrl + '/api/credentials/user', 'PUT', { name: 'nobody2', newPassword: 'secret' });
      assert.equal(res.status, 403);
    } finally {
      (db as unknown as { updateUserPassword: unknown }).updateUserPassword = original;
    }
  });

  it('config/admin 非法 body 走错误中间件 500', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/config/admin', 'PUT', {});
    assert.equal(res.status, 500);
  });
});
