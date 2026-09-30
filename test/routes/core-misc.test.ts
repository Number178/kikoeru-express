import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, jsonRequest } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('auth / config / credentials / review / history / version', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('POST /auth/me 登录成功、422、401', async () => {
    const ok = await postJson(app.baseUrl + '/api/auth/me', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: 'admin' }),
    });
    assert.equal(ok.status, 200);
    assert.equal(typeof (ok.body as { token?: string }).token, 'string');

    const short = await postJson(app.baseUrl + '/api/auth/me', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'a', password: 'b' }),
    });
    assert.equal(short.status, 422);

    const wrong = await postJson(app.baseUrl + '/api/auth/me', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: 'wrongpass' }),
    });
    assert.equal(wrong.status, 401);
  });

  it('GET /auth/me 返回当前用户与 auth 开关', async () => {
    const res = await getJson(app.baseUrl + '/api/auth/me');
    assert.equal(res.status, 200);
    const body = res.body as { user?: { name?: string }; auth?: boolean };
    assert.equal(body.user?.name, 'admin');
    assert.equal(body.auth, false);
  });

  it('GET /config/shared 与 /config/admin', async () => {
    const shared = await getJson(app.baseUrl + '/api/config/shared');
    assert.equal(shared.status, 200);
    assert.ok((shared.body as { sharedConfig?: unknown }).sharedConfig !== undefined);

    const admin = await getJson(app.baseUrl + '/api/config/admin');
    assert.equal(admin.status, 200);
    const cfg = (admin.body as { config?: Record<string, unknown> }).config;
    assert.ok(cfg, '应返回 config');
    assert.equal(cfg?.md5secret, undefined, '不应泄露 md5secret');
    assert.equal(cfg?.jwtsecret, undefined, '不应泄露 jwtsecret');
  });

  it('PUT /config/admin 保存（空改动）与 POST /config/admin/refresh-tags', async () => {
    const saved = await jsonRequest(app.baseUrl + '/api/config/admin', 'PUT', { config: {} });
    assert.equal(saved.status, 200);
    assert.equal(typeof (saved.body as { message?: string }).message, 'string');

    const refresh = await postJson(app.baseUrl + '/api/config/admin/refresh-tags');
    assert.equal(refresh.status, 200);
    assert.equal(typeof (refresh.body as { message?: string }).message, 'string');
  });

  it('credentials: 列出 / 创建 / 重复创建 403 / 改密 / 删除', async () => {
    const list0 = await getJson(app.baseUrl + '/api/credentials/users');
    assert.equal(list0.status, 200);
    assert.ok(Array.isArray((list0.body as { users?: unknown[] }).users));

    const created = await jsonRequest(app.baseUrl + '/api/credentials/user', 'POST', { name: 'testuser', password: 'secret', group: 'user' });
    assert.equal(created.status, 200);
    assert.equal(typeof (created.body as { message?: string }).message, 'string');

    const dup = await jsonRequest(app.baseUrl + '/api/credentials/user', 'POST', { name: 'testuser', password: 'secret', group: 'user' });
    assert.equal(dup.status, 403);

    const bad = await jsonRequest(app.baseUrl + '/api/credentials/user', 'POST', { name: 'x', password: 'y', group: 'user' });
    assert.equal(bad.status, 422);

    const changed = await jsonRequest(app.baseUrl + '/api/credentials/user', 'PUT', { name: 'testuser', newPassword: 'newsecret' });
    assert.equal(changed.status, 200);

    const deleted = await jsonRequest(app.baseUrl + '/api/credentials/user', 'DELETE', { users: [{ name: 'testuser' }] });
    assert.equal(deleted.status, 200);
    assert.equal(typeof (deleted.body as { message?: string }).message, 'string');
  });

  it('review: 提交 / 列表 / 删除', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'ReviewWork', duration: 2 });
    const put = await jsonRequest(app.baseUrl + '/api/review', 'PUT', { work_id: seeded.workId, rating: 5, review_text: 'good', progress: 'listened' });
    assert.equal(put.status, 200);

    const list = await getJson(app.baseUrl + '/api/review');
    assert.equal(list.status, 200);
    assert.ok(((list.body as { works?: unknown[] }).works || []).length >= 1);

    const del = await jsonRequest(app.baseUrl + '/api/review?work_id=' + seeded.workId, 'DELETE');
    assert.equal(del.status, 200);
    assert.equal(typeof (del.body as { message?: string }).message, 'string');
  });

  it('history: 更新状态 / 列表 / 删除', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'HistroyWork', duration: 2 });
    const put = await jsonRequest(app.baseUrl + '/api/histroy', 'PUT', { work_id: seeded.workId, state: { lastTrack: 0 } });
    assert.equal(put.status, 200);

    const list = await getJson(app.baseUrl + '/api/histroy');
    assert.equal(list.status, 200);

    const del = await jsonRequest(app.baseUrl + '/api/histroy', 'DELETE', { work_id: seeded.workId });
    assert.equal(del.status, 200);
    assert.equal(typeof (del.body as { message?: string }).message, 'string');
  });

  it('GET /version 返回 current（网络受限则跳过）', async (t) => {
    try {
      const res = await getJson(app.baseUrl + '/api/version', { signal: AbortSignal.timeout(15000) });
      assert.equal(res.status, 200);
      assert.equal(typeof (res.body as { current?: string }).current, 'string');
    } catch {
      t.skip('网络受限：/api/version 依赖 GitHub API');
    }
  });
});
