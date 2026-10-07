/** browse 未覆盖分支：无 path 取默认目录、符号链接跟随/断链、回退主目录失败、check 文件与 openlist 异常。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { jsonRequest } from '../helpers/http';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
import { config, CREDENTIAL_PLACEHOLDER } from '../../src/config';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { openlistMock } from '../helpers/openlistMock';
import { trySymlink } from '../helpers/symlink';

describe('browse 覆盖补充', () => {
  let app: TestApp;
  let mock: MockServer;
  before(async () => { app = await startTestApp(); mock = await startMockServer(openlistMock); });
  after(async () => { await mock.close(); await app.close(); });

  it('POST /browse/local 无 path 时使用 voiceWorkDefaultPath', async () => {
    const original = config.voiceWorkDefaultPath;
    config.voiceWorkDefaultPath = TEST_MEDIA_ROOT;
    try {
      const res = await jsonRequest(app.baseUrl + '/api/browse/local', 'POST', {});
      assert.equal(res.status, 200);
      assert.equal((res.body as { path: string }).path, path.resolve(TEST_MEDIA_ROOT));
    } finally {
      config.voiceWorkDefaultPath = original;
    }
  });

  it('POST /browse/local 跟随符号链接目录、跳过断链', async () => {
    const base = path.join(TEST_MEDIA_ROOT, 'browse-links');
    fs.rmSync(base, { recursive: true, force: true });
    fs.mkdirSync(path.join(base, 'real-dir'), { recursive: true });
    // Windows 无权限时创建不了符号链接：目录链接退化成 junction，断链链接只能跳过断言
    const linkCreated = trySymlink(path.join(base, 'real-dir'), path.join(base, 'link-dir'), 'junction');
    const brokenLinkCreated = trySymlink(path.join(base, 'missing'), path.join(base, 'broken-link'));

    const res = await jsonRequest(app.baseUrl + '/api/browse/local', 'POST', { path: base });
    assert.equal(res.status, 200);
    const names = (res.body as { entries: Array<{ name: string }> }).entries.map((e) => e.name).sort();
    assert.ok(names.includes('real-dir'));
    if (linkCreated) assert.ok(names.includes('link-dir'), '指向目录的符号链接应跟随');
    if (brokenLinkCreated) assert.ok(!names.includes('broken-link'), '断链符号链接应跳过');

    fs.rmSync(base, { recursive: true, force: true });
  });

  it('POST /browse/local 原路径不是文件夹时回退并提示', async () => {
    const filePath = path.join(TEST_MEDIA_ROOT, 'browse-notdir-file');
    fs.writeFileSync(filePath, 'x');
    const res = await jsonRequest(app.baseUrl + '/api/browse/local', 'POST', { path: path.join(filePath, 'child') });
    assert.equal(res.status, 200);
    assert.match((res.body as { notice: string }).notice, /不是文件夹/);
    fs.rmSync(filePath, { force: true });
  });

  it('POST /browse/local 原路径与主目录都不可读时 400', async () => {
    const originalHome = os.homedir;
    (os as unknown as { homedir: () => string }).homedir = () => '/no/such/home/kikoeru';
    try {
      const res = await jsonRequest(app.baseUrl + '/api/browse/local', 'POST', { path: '/definitely/not/exist/kikoeru' });
      assert.equal(res.status, 400);
      assert.match((res.body as { error: string }).error, /无法读取文件夹/);
    } finally {
      (os as unknown as { homedir: () => string }).homedir = originalHome;
    }
  });

  it('POST /browse/check 本地文件与 ENOTDIR 都返回不是文件夹', async () => {
    const filePath = path.join(TEST_MEDIA_ROOT, 'browse-check-file');
    fs.writeFileSync(filePath, 'x');

    const notDir = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', { mode: 'local', path: filePath });
    assert.equal((notDir.body as { ok: boolean }).ok, false);
    assert.match((notDir.body as { error: string }).error, /不是文件夹/);

    const enotdir = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', { mode: 'local', path: path.join(filePath, 'child') });
    assert.equal((enotdir.body as { ok: boolean }).ok, false);
    assert.match((enotdir.body as { error: string }).error, /不是文件夹/);

    fs.rmSync(filePath, { force: true });
  });

  it('POST /browse/check openlist 连接失败返回原始 message', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', {
      mode: 'openlist', url: 'http://127.0.0.1:1', path: '/',
    });
    assert.equal((res.body as { ok: boolean }).ok, false);
    assert.equal(typeof (res.body as { error?: string }).error, 'string');
    assert.ok((res.body as { error: string }).error.length > 0);
  });

  it('POST /browse/openlist 子路径 parent 为上级、只回目录', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/openlist', 'POST', {
      url: mock.url, username: 'u', password: 'p', path: '/folder-a',
    });
    assert.equal(res.status, 200);
    const body = res.body as { parent: string | null; entries: unknown[] };
    assert.equal(body.parent, '/');
    assert.deepEqual(body.entries, []);
  });

  it('POST /browse/local EPERM 时 400 提示没有访问权限', async () => {
    const originalReaddir = fs.promises.readdir;
    (fs.promises as unknown as { readdir: unknown }).readdir = async () => {
      const err = new Error('eperm') as Error & { code?: string };
      err.code = 'EPERM';
      throw err;
    };
    try {
      const res = await jsonRequest(app.baseUrl + '/api/browse/local', 'POST', { path: '/some/eperm/dir' });
      assert.equal(res.status, 400);
      assert.match((res.body as { error: string }).error, /没有访问权限/);
    } finally {
      (fs.promises as unknown as { readdir: unknown }).readdir = originalReaddir;
    }
  });

  it('POST /browse/check openlist 路径为 /boom 时返回原始 message', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', {
      mode: 'openlist', url: mock.url, username: 'u', password: 'p', path: '/boom',
    });
    assert.equal((res.body as { ok: boolean }).ok, false);
    assert.match((res.body as { error: string }).error, /OpenList 接口错误/);
  });

  it('POST /browse/check openlist 缺 path 时提示填写根路径', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', { mode: 'openlist' });
    assert.equal((res.body as { ok: boolean }).ok, false);
    assert.match((res.body as { error: string }).error, /OpenList 根路径/);
  });

  it('parseOpenListParams：密码为用户占位符时按别名回填真实密码', async () => {
    const saved = { name: 'saved-ol', type: 'openlist', url: mock.url, username: 'u2', password: 'pw2' } as unknown as (typeof config.rootFolders)[number];
    config.rootFolders.push(saved);
    try {
      const res = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', {
        mode: 'openlist', url: mock.url, name: 'saved-ol', password: CREDENTIAL_PLACEHOLDER, path: '/',
      });
      assert.equal((res.body as { ok: boolean }).ok, true);

      // 找不到对应媒体库时清空密码
      const unknown = await jsonRequest(app.baseUrl + '/api/browse/check', 'POST', {
        mode: 'openlist', url: mock.url, name: 'not-saved', password: CREDENTIAL_PLACEHOLDER, path: '/',
      });
      assert.equal((unknown.body as { ok: boolean }).ok, true);
    } finally {
      const i = config.rootFolders.indexOf(saved);
      if (i >= 0) config.rootFolders.splice(i, 1);
    }
  });

  it('POST /browse/openlist /boom 返回 400 与具体错误', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/browse/openlist', 'POST', {
      url: mock.url, username: 'u', password: 'p', path: '/boom',
    });
    assert.equal(res.status, 400);
    assert.match((res.body as { error: string }).error, /无法读取 OpenList 目录/);
  });
});

