/** 作品内文件管理写接口权限测试：按用户 allow_file_write 开关校验（admin 默认开启，其余用户默认关闭）。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, request } from '../helpers/http';
import { seedWorkWithTrack } from '../helpers/db';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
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

async function assertAllWriteEndpointsStatus(
  baseUrl: string,
  workId: number,
  workDir: string,
  token: string,
  expectedStatus: number,
  tag: string,
): Promise<void> {
  const authOnly = { authorization: 'Bearer ' + token };
  const headers = { ...authOnly, 'content-type': 'application/json' };

  const mkdir = await postJson(`${baseUrl}/api/files/${workId}/mkdir`, { headers, body: JSON.stringify({ path: '', name: `nope-${tag}` }) });
  assert.equal(mkdir.status, expectedStatus, `mkdir ${tag}`);

  const rename = await postJson(`${baseUrl}/api/files/${workId}/rename`, { headers, body: JSON.stringify({ path: 'note.txt', newName: `x-${tag}.txt` }) });
  assert.equal(rename.status, expectedStatus, `rename ${tag}`);

  const move = await postJson(`${baseUrl}/api/files/${workId}/move`, { headers, body: JSON.stringify({ paths: ['note.txt'], target: '' }) });
  assert.equal(move.status, expectedStatus, `move ${tag}`);

  const copy = await postJson(`${baseUrl}/api/files/${workId}/copy`, { headers, body: JSON.stringify({ paths: ['note.txt'], target: '' }) });
  assert.equal(copy.status, expectedStatus, `copy ${tag}`);

  const del = await postJson(`${baseUrl}/api/files/${workId}/delete`, { headers, body: JSON.stringify({ paths: ['note.txt'], recursive: false }) });
  assert.equal(del.status, expectedStatus, `delete ${tag}`);

  const gbk = await postJson(`${baseUrl}/api/files/${workId}/fix-gbk`, { headers, body: JSON.stringify({ paths: [], dryRun: true }) });
  assert.equal(gbk.status, expectedStatus, `fix-gbk ${tag}`);

  const form = new FormData();
  form.append('path', '');
  form.append('files', new Blob(['blocked']), `blocked-${tag}.lrc`);
  const upload = await request(`${baseUrl}/api/files/${workId}/upload`, {
    method: 'POST',
    headers: authOnly,
    body: form,
  });
  assert.equal(upload.status, expectedStatus, `upload ${tag}`);
  if (expectedStatus === 403) {
    assert.equal(fs.existsSync(path.join(TEST_MEDIA_ROOT, workDir, `blocked-${tag}.lrc`)), false);
    assert.equal(fs.existsSync(path.join(TEST_MEDIA_ROOT, workDir, `nope-${tag}`)), false);
  }
}

describe('作品内文件管理 /api/files/:id 用户级写入开关', () => {
  let app: TestApp;
  let guestToken = '';
  let userToken = '';
  let adminToken = '';
  let workDir = '';
  let workId = 0;

  before(async () => {
    app = await startTestApp({ auth: true });
    adminToken = await login(app.baseUrl, 'admin', 'admin');

    // 直接插库依赖默认值 false；再通过 API 创建用户验证接口默认行为
    await knex('t_user').insert({ name: 'guest01', password: md5('guest01pass'), group: 'guest' });
    const createUserRes = await postJson(`${app.baseUrl}/api/credentials/user`, {
      headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'user01', password: 'user01pass', group: 'user' }),
    });
    assert.equal(createUserRes.status, 200);

    guestToken = await login(app.baseUrl, 'guest01', 'guest01pass');
    userToken = await login(app.baseUrl, 'user01', 'user01pass');

    workDir = 'wf-auth-' + Date.now().toString(36);
    fs.mkdirSync(path.join(TEST_MEDIA_ROOT, workDir), { recursive: true });
    fs.writeFileSync(path.join(TEST_MEDIA_ROOT, workDir, 'note.txt'), 'hello');
    const seeded = await seedWorkWithTrack({
      workDir,
      relPath: 'note.txt',
      ext: '.txt',
      duration: 0,
      title: 'WF auth',
    });
    workId = seeded.workId;
  });

  after(async () => {
    await app.close();
  });

  it('admin 默认开启写入，user 与 guest 默认关闭但可读文件树/预览/下载', async () => {
    const adminMe = await getJson(`${app.baseUrl}/api/auth/me`, { headers: { authorization: 'Bearer ' + adminToken } });
    assert.equal(adminMe.status, 200);
    assert.equal((adminMe.body as { user: { allowFileWrite: boolean } }).user.allowFileWrite, true);

    const adminTree = await getJson(`${app.baseUrl}/api/files/${workId}/tree`, { headers: { authorization: 'Bearer ' + adminToken } });
    assert.equal(adminTree.status, 200);
    assert.equal((adminTree.body as { writable: boolean }).writable, true);

    for (const [name, token] of [['user01', userToken], ['guest01', guestToken]] as const) {
      const headers = { authorization: 'Bearer ' + token };
      const me = await getJson(`${app.baseUrl}/api/auth/me`, { headers });
      assert.equal(me.status, 200);
      assert.equal((me.body as { user: { allowFileWrite: boolean } }).user.allowFileWrite, false, `${name} 默认应拒绝写入`);

      const tree = await getJson(`${app.baseUrl}/api/files/${workId}/tree`, { headers });
      assert.equal(tree.status, 200);
      assert.equal((tree.body as { writable: boolean }).writable, false, `${name} 树 writable 应为 false`);

      const content = await request(`${app.baseUrl}/api/files/${workId}/content?path=note.txt`, { headers });
      assert.equal(content.status, 200);
      assert.equal(content.text, 'hello');

      const download = await request(`${app.baseUrl}/api/files/${workId}/download?path=note.txt`, { headers });
      assert.equal(download.status, 200);
      assert.equal(download.text, 'hello');

      await assertAllWriteEndpointsStatus(app.baseUrl, workId, workDir, token, 403, name);
    }
  });

  it('admin 可自行关闭自身写入权限且无需重登立即生效，再重新开启恢复可写', async () => {
    const adminHeaders = { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' };

    const disable = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ allowFileWrite: false }),
    });
    assert.equal(disable.status, 200);
    assert.equal((disable.body as { allowFileWrite: boolean }).allowFileWrite, false);

    const meOff = await getJson(`${app.baseUrl}/api/auth/me`, { headers: { authorization: 'Bearer ' + adminToken } });
    assert.equal((meOff.body as { user: { allowFileWrite: boolean } }).user.allowFileWrite, false);

    const treeOff = await getJson(`${app.baseUrl}/api/files/${workId}/tree`, { headers: { authorization: 'Bearer ' + adminToken } });
    assert.equal((treeOff.body as { writable: boolean }).writable, false);

    await assertAllWriteEndpointsStatus(app.baseUrl, workId, workDir, adminToken, 403, 'admin-off');

    const enable = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'admin', allowFileWrite: true }),
    });
    assert.equal(enable.status, 200);
    assert.equal((enable.body as { allowFileWrite: boolean }).allowFileWrite, true);

    const mkdir = await postJson(`${app.baseUrl}/api/files/${workId}/mkdir`, {
      headers: adminHeaders,
      body: JSON.stringify({ path: '', name: 'admin-dir' }),
    });
    assert.equal(mkdir.status, 200);
    assert.equal(fs.statSync(path.join(TEST_MEDIA_ROOT, workDir, 'admin-dir')).isDirectory(), true);
  });

  it('user 与 guest 可自行开关写入权限；非 admin 改他人 403', async () => {
    const userAuth = { authorization: 'Bearer ' + userToken };
    const userJson = { ...userAuth, 'content-type': 'application/json' };
    const guestAuth = { authorization: 'Bearer ' + guestToken };
    const guestJson = { ...guestAuth, 'content-type': 'application/json' };

    // 非 admin 不能修改他人开关
    const cross = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: userJson,
      body: JSON.stringify({ name: 'guest01', allowFileWrite: true }),
    });
    assert.equal(cross.status, 403);

    // user 省略 name 自行开启
    const userOn = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: userJson,
      body: JSON.stringify({ allowFileWrite: true }),
    });
    assert.equal(userOn.status, 200);
    assert.equal((userOn.body as { name: string; allowFileWrite: boolean }).name, 'user01');

    const userTreeOn = await getJson(`${app.baseUrl}/api/files/${workId}/tree`, { headers: userAuth });
    assert.equal((userTreeOn.body as { writable: boolean }).writable, true);

    const userForm = new FormData();
    userForm.append('path', '');
    userForm.append('files', new Blob(['user-lrc']), 'user.lrc');
    const userUpload = await request(`${app.baseUrl}/api/files/${workId}/upload`, {
      method: 'POST',
      headers: userAuth,
      body: userForm,
    });
    assert.equal(userUpload.status, 200);
    assert.equal((userUpload.body as { success?: boolean }).success, true);

    // user 再次关闭后被拒
    const userOff = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: userJson,
      body: JSON.stringify({ name: 'user01', allowFileWrite: false }),
    });
    assert.equal(userOff.status, 200);
    const userMkdirBlocked = await postJson(`${app.baseUrl}/api/files/${workId}/mkdir`, {
      headers: userJson,
      body: JSON.stringify({ path: '', name: 'user-blocked' }),
    });
    assert.equal(userMkdirBlocked.status, 403);

    // guest 自行开启后也可写入
    const guestOn = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: guestJson,
      body: JSON.stringify({ allowFileWrite: true }),
    });
    assert.equal(guestOn.status, 200);

    const guestMkdir = await postJson(`${app.baseUrl}/api/files/${workId}/mkdir`, {
      headers: guestJson,
      body: JSON.stringify({ path: '', name: 'guest-dir' }),
    });
    assert.equal(guestMkdir.status, 200);
    assert.equal(fs.statSync(path.join(TEST_MEDIA_ROOT, workDir, 'guest-dir')).isDirectory(), true);

    // admin 可代为关闭 guest
    const adminCloseGuest = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'guest01', allowFileWrite: false }),
    });
    assert.equal(adminCloseGuest.status, 200);
    const guestAfter = await getJson(`${app.baseUrl}/api/auth/me`, { headers: guestAuth });
    assert.equal((guestAfter.body as { user: { allowFileWrite: boolean } }).user.allowFileWrite, false);
  });

  it('users 列表返回 allowFileWrite，创建用户支持显式开启，校验非法参数与不存在用户', async () => {
    const adminHeaders = { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' };

    const createWithWrite = await postJson(`${app.baseUrl}/api/credentials/user`, {
      headers: adminHeaders,
      body: JSON.stringify({ name: 'writer01', password: 'writer01pass', group: 'user', allowFileWrite: true }),
    });
    assert.equal(createWithWrite.status, 200);

    const usersRes = await getJson(`${app.baseUrl}/api/credentials/users`, {
      headers: { authorization: 'Bearer ' + adminToken },
    });
    assert.equal(usersRes.status, 200);
    const users = (usersRes.body as { users: Array<{ name: string; group: string; allowFileWrite: boolean }> }).users;
    const byName = new Map(users.map((u) => [u.name, u]));
    assert.equal(byName.get('admin')?.allowFileWrite, true);
    assert.equal(byName.get('user01')?.allowFileWrite, false);
    assert.equal(byName.get('guest01')?.allowFileWrite, false);
    assert.equal(byName.get('writer01')?.allowFileWrite, true);

    const badCreate = await postJson(`${app.baseUrl}/api/credentials/user`, {
      headers: adminHeaders,
      body: JSON.stringify({ name: 'baduser1', password: 'baduser1pass', group: 'user', allowFileWrite: 'true' }),
    });
    assert.equal(badCreate.status, 422);

    const badToggle = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'user01', allowFileWrite: 'yes' }),
    });
    assert.equal(badToggle.status, 422);

    const missing = await request(`${app.baseUrl}/api/credentials/user/file-write`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'nobody01', allowFileWrite: true }),
    });
    assert.equal(missing.status, 404);
  });
});
