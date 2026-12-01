import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { config } from '../../src/config';
import { hashWritebackKey } from '../../src/auth/kikoetaWriteback';

const KEY = 'Abcdef0123456789';

interface WritebackStatus {
  enabled: boolean;
  hasKey: boolean;
  authMode: string;
}

function putWriteback(app: TestApp, body: unknown) {
  return jsonRequest(app.baseUrl + '/api/config/admin', 'PUT', { config: {}, kikoetaWriteback: body });
}

describe('管理后台 · Kikoeta 歌词回写设置', () => {
  let app: TestApp;

  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  const saved = () => ({
    enabled: config.kikoetaWritebackEnabled,
    auth: config.kikoetaWritebackAuth,
    keyHash: config.kikoetaWritebackKeyHash,
  });
  const restore = (s: ReturnType<typeof saved>) => {
    config.kikoetaWritebackEnabled = s.enabled;
    config.kikoetaWritebackAuth = s.auth;
    config.kikoetaWritebackKeyHash = s.keyHash;
  };

  it('GET /config/admin 返回回写状态且不泄露密钥 hash', async () => {
    const res = await getJson(app.baseUrl + '/api/config/admin');
    assert.equal(res.status, 200);
    const body = res.body as { config: Record<string, unknown>; kikoetaWriteback: WritebackStatus };
    assert.equal(body.config.kikoetaWritebackEnabled, undefined);
    assert.equal(body.config.kikoetaWritebackAuth, undefined);
    assert.equal(body.config.kikoetaWritebackKeyHash, undefined);
    assert.equal(typeof body.kikoetaWriteback.enabled, 'boolean');
    assert.equal(typeof body.kikoetaWriteback.hasKey, 'boolean');
    assert.ok(['account', 'account_and_key'].includes(body.kikoetaWriteback.authMode));
  });

  it('非法提交返回 400 且不改动配置', async () => {
    const prev = saved();
    try {
      assert.equal((await putWriteback(app, { enabled: 'yes' })).status, 400);
      assert.equal((await putWriteback(app, { enabled: true, authMode: 'nope' })).status, 400);
      assert.equal((await putWriteback(app, { enabled: true, key: 'too-short' })).status, 400);
      assert.equal(config.kikoetaWritebackEnabled, prev.enabled);
      assert.equal(config.kikoetaWritebackAuth, prev.auth);
      assert.equal(config.kikoetaWritebackKeyHash, prev.keyHash);
    } finally {
      restore(prev);
    }
  });

  it('保存 16 位密钥时只存 sha256，重复保存沿用已有密钥', async () => {
    const prev = saved();
    try {
      const first = await putWriteback(app, { enabled: true, key: KEY });
      assert.equal(first.status, 200);
      assert.deepEqual((first.body as { kikoetaWriteback: WritebackStatus }).kikoetaWriteback, {
        enabled: true, hasKey: true, authMode: 'account_and_key',
      });
      assert.equal(config.kikoetaWritebackKeyHash, hashWritebackKey(KEY));

      // 不传 key 时沿用已有 hash；站点未开启用户验证时强制使用密钥验证
      const second = await putWriteback(app, { enabled: true, authMode: 'account' });
      assert.equal(second.status, 200);
      assert.deepEqual((second.body as { kikoetaWriteback: WritebackStatus }).kikoetaWriteback, {
        enabled: true, hasKey: true, authMode: 'account_and_key',
      });
      assert.equal(config.kikoetaWritebackAuth, 'account_and_key');
      assert.equal(config.kikoetaWritebackKeyHash, hashWritebackKey(KEY));

      // 关闭回写不会清掉密钥，方便再次开启
      const third = await putWriteback(app, { enabled: false });
      assert.equal(third.status, 200);
      assert.equal(config.kikoetaWritebackEnabled, false);
      assert.equal(config.kikoetaWritebackKeyHash, hashWritebackKey(KEY));
    } finally {
      restore(prev);
    }
  });

  it('未开启用户验证时，开启回写必须先设置密钥', async () => {
    const prev = saved();
    const prevAuth = config.auth;
    try {
      config.auth = false;
      config.kikoetaWritebackKeyHash = '';
      const res = await putWriteback(app, { enabled: true });
      assert.equal(res.status, 400);
      assert.match((res.body as { error?: string }).error ?? '', /必须设置 16 位写回密钥/);
      assert.equal(config.kikoetaWritebackEnabled, prev.enabled);
    } finally {
      config.auth = prevAuth;
      restore(prev);
    }
  });

  it('未开启用户验证时，管理端状态固定展示为 account_and_key', async () => {
    const prev = saved();
    const prevAuth = config.auth;
    try {
      config.auth = false;
      config.kikoetaWritebackAuth = 'account';
      const res = await getJson(app.baseUrl + '/api/config/admin');
      assert.equal(res.status, 200);
      assert.equal(
        (res.body as { kikoetaWriteback: WritebackStatus }).kikoetaWriteback.authMode,
        'account_and_key',
      );
    } finally {
      config.auth = prevAuth;
      restore(prev);
    }
  });
});
