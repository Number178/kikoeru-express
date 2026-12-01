import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson } from '../helpers/http';
import { seedWorkWithTrack } from '../helpers/db';
import { config } from '../../src/config';
import { hashWritebackKey } from '../../src/auth/kikoetaWriteback';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

const KEY = 'Abcdef0123456789';

let seq = 0;

interface SeededWork {
  workId: number;
  absAudio: string;
}

async function seedWork(): Promise<SeededWork> {
  seq += 1;
  const workDir = 'wb-auth-' + seq + '-' + Date.now().toString(36);
  const absDir = path.join(TEST_MEDIA_ROOT, workDir);
  const absAudio = path.join(absDir, 'track.mp3');
  fs.mkdirSync(absDir, { recursive: true });
  fs.writeFileSync(absAudio, 'fake audio');

  const seeded = await seedWorkWithTrack({ workDir, relPath: 'track.mp3', ext: '.mp3', duration: 0 });
  return { workId: seeded.workId, absAudio };
}

/** 带自定义请求头的 save-lrc（用于回写密钥） */
async function saveLrc(app: TestApp, workId: number, body: unknown, headers: Record<string, string>) {
  const res = await fetch(app.baseUrl + '/api/media/save-lrc/' + workId, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

describe('media save-lrc 歌词回写（站点开启鉴权）', () => {
  let app: TestApp;
  let token = '';

  before(async () => {
    app = await startTestApp({ auth: true });
    const login = await postJson(app.baseUrl + '/api/auth/me', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: 'admin' }),
    });
    token = (login.body as { token?: string }).token;
    assert.ok(token, 'admin 登录应返回 token');
  });
  after(async () => { await app.close(); });

  const withWriteback = async <T>(patch: Partial<typeof config>, fn: () => Promise<T>): Promise<T> => {
    const saved = {
      enabled: config.kikoetaWritebackEnabled,
      auth: config.kikoetaWritebackAuth,
      keyHash: config.kikoetaWritebackKeyHash,
    };
    Object.assign(config, patch);
    try {
      return await fn();
    } finally {
      config.kikoetaWritebackEnabled = saved.enabled;
      config.kikoetaWritebackAuth = saved.auth;
      config.kikoetaWritebackKeyHash = saved.keyHash;
    }
  };

  it('config/shared 用站点验证方式描述回写能力', async () => {
    const res = await getJson(app.baseUrl + '/api/config/shared', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
    assert.deepEqual(
      (res.body as { sharedConfig: { kikoetaWriteback: unknown } }).sharedConfig.kikoetaWriteback,
      { enabled: false, authentication: 'account' },
    );
  });

  it('未登录回写 401；仅账号验证下 admin 可回写', async () => {
    const work = await seedWork();
    const body = { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'auth lyric' };

    await withWriteback({ kikoetaWritebackEnabled: true, kikoetaWritebackAuth: 'account' }, async () => {
      const anonymous = await saveLrc(app, work.workId, body, {});
      assert.equal(anonymous.status, 401);

      const authorized = await saveLrc(app, work.workId, body, { authorization: 'Bearer ' + token });
      assert.equal(authorized.status, 200);
    });
    assert.equal(
      fs.readFileSync(path.join(path.dirname(work.absAudio), 'kikoeta.lrc', 'track.kikoeta.lrc'), 'utf8'),
      'auth lyric',
    );
  });

  it('账号 + 密钥验证：未配置 503，密钥错误 403，正确 200', async () => {    const work = await seedWork();
    const auth = { authorization: 'Bearer ' + token };
    const body = { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'key lyric' };

    await withWriteback({ kikoetaWritebackEnabled: true, kikoetaWritebackAuth: 'account_and_key' }, async () => {
      const unconfigured = await saveLrc(app, work.workId, body, auth);
      assert.equal(unconfigured.status, 503);
      assert.deepEqual(unconfigured.body, { code: 'writeback_unconfigured' });
    });

    await withWriteback({
      kikoetaWritebackEnabled: true,
      kikoetaWritebackAuth: 'account_and_key',
      kikoetaWritebackKeyHash: hashWritebackKey(KEY),
    }, async () => {
      const wrong = await saveLrc(app, work.workId, body, { ...auth, 'x-kikoeru-writeback-key': 'Abcdef0123456780' });
      assert.equal(wrong.status, 403);
      assert.deepEqual(wrong.body, { code: 'key_invalid' });

      const ok = await saveLrc(app, work.workId, body, { ...auth, 'x-kikoeru-writeback-key': KEY });
      assert.equal(ok.status, 200);
    });
    assert.equal(
      fs.readFileSync(path.join(path.dirname(work.absAudio), 'kikoeta.lrc', 'track.kikoeta.lrc'), 'utf8'),
      'key lyric',
    );
  });

  it('账号 + 密钥验证：只带密钥未登录也返回 401', async () => {
    const work = await seedWork();
    const body = { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'key only' };
    await withWriteback({
      kikoetaWritebackEnabled: true,
      kikoetaWritebackAuth: 'account_and_key',
      kikoetaWritebackKeyHash: hashWritebackKey(KEY),
    }, async () => {
      const onlyKey = await saveLrc(app, work.workId, body, { 'x-kikoeru-writeback-key': KEY });
      assert.equal(onlyKey.status, 401);

      const onlyToken = await saveLrc(app, work.workId, body, { authorization: 'Bearer ' + token });
      assert.equal(onlyToken.status, 403);
      assert.deepEqual(onlyToken.body, { code: 'key_invalid' });
    });
  });

  it('管理后台不允许在站点鉴权下开启密钥验证却没有密钥', async () => {
    const saved = {
      enabled: config.kikoetaWritebackEnabled,
      auth: config.kikoetaWritebackAuth,
      keyHash: config.kikoetaWritebackKeyHash,
    };
    config.kikoetaWritebackKeyHash = '';
    try {
      const res = await fetch(app.baseUrl + '/api/config/admin', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ config: {}, kikoetaWriteback: { enabled: true, authMode: 'account_and_key' } }),
      });
      assert.equal(res.status, 400);
      assert.match((await res.json() as { error?: string }).error ?? '', /写回密钥/);
      assert.equal(config.kikoetaWritebackEnabled, saved.enabled);
    } finally {
      Object.assign(config, {
        kikoetaWritebackEnabled: saved.enabled,
        kikoetaWritebackAuth: saved.auth,
        kikoetaWritebackKeyHash: saved.keyHash,
      });
    }
  });
});
