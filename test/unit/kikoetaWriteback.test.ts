import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkWritebackAccess,
  getWritebackCapabilities,
  getWritebackConfig,
  hashWritebackKey,
  matchesWritebackKey,
  validWritebackKey,
} from '../../src/auth/kikoetaWriteback';
import type { WritebackConfig } from '../../src/auth/kikoetaWriteback';

const KEY = 'Abcdef0123456789';
const KEY_HASH = hashWritebackKey(KEY);

function writebackConfig(patch: Partial<WritebackConfig> = {}): WritebackConfig {
  return { enabled: true, keyHash: '', authMode: 'account', ...patch };
}

describe('kikoetaWriteback 配置解析', () => {
  it('validWritebackKey 只接受 16 位英文字母或数字', () => {
    assert.equal(validWritebackKey(KEY), true);
    assert.equal(validWritebackKey('short'), false);
    assert.equal(validWritebackKey('Abcdef01234567890'), false);
    assert.equal(validWritebackKey('Abcdef01234567-9'), false);
    assert.equal(validWritebackKey(1234567890123456), false);
    assert.equal(validWritebackKey(undefined), false);
  });

  it('hashWritebackKey 稳定且为 64 位十六进制', () => {
    assert.match(KEY_HASH, /^[a-f0-9]{64}$/);
    assert.equal(hashWritebackKey(KEY), KEY_HASH);
    assert.notEqual(hashWritebackKey('Abcdef0123456780'), KEY_HASH);
  });

  it('getWritebackConfig 缺省关闭且不泄露非法 hash', () => {
    assert.deepEqual(getWritebackConfig({}), { enabled: false, keyHash: '', authMode: 'account_and_key' });
    assert.deepEqual(
      getWritebackConfig({ kikoetaWritebackEnabled: true, kikoetaWritebackKeyHash: 'not-a-hash' }),
      { enabled: true, keyHash: '', authMode: 'account_and_key' },
    );
  });

  it('getWritebackConfig 读取已保存的开关 / 密钥 / 验证方式', () => {
    assert.deepEqual(
      getWritebackConfig({
        kikoetaWritebackEnabled: true,
        kikoetaWritebackKeyHash: KEY_HASH,
        kikoetaWritebackAuth: 'account',
      }),
      { enabled: true, keyHash: KEY_HASH, authMode: 'account' },
    );
    assert.equal(
      getWritebackConfig({ kikoetaWritebackEnabled: 'yes' as unknown as boolean }).enabled,
      false,
    );
  });

  it('getWritebackCapabilities 在未开启鉴权时固定返回 key', () => {
    const source = { kikoetaWritebackEnabled: true, kikoetaWritebackAuth: 'account_and_key' };
    assert.deepEqual(getWritebackCapabilities(source, false), { enabled: true, authentication: 'key' });
    assert.deepEqual(getWritebackCapabilities(source, true), { enabled: true, authentication: 'account_and_key' });
    assert.deepEqual(getWritebackCapabilities({}, true), { enabled: false, authentication: 'account_and_key' });
    assert.deepEqual(getWritebackCapabilities({}, false), { enabled: false, authentication: 'key' });
  });

  it('matchesWritebackKey 校验长度与内容', () => {
    assert.equal(matchesWritebackKey(KEY, KEY_HASH), true);
    assert.equal(matchesWritebackKey('Abcdef0123456780', KEY_HASH), false);
    assert.equal(matchesWritebackKey('bad-key', KEY_HASH), false);
    assert.equal(matchesWritebackKey(KEY, ''), false);
    assert.equal(matchesWritebackKey(KEY, '1234'), false);
  });
});

describe('kikoetaWriteback 鉴权', () => {
  it('回写关闭时返回 404', () => {
    assert.deepEqual(
      checkWritebackAccess(writebackConfig({ enabled: false }), { authEnabled: false }),
      { status: 404, code: 'writeback_disabled' },
    );
  });

  it('站点未开启鉴权时强制密钥：未配置 503、缺失或错误 403、正确放行', () => {
    assert.deepEqual(
      checkWritebackAccess(writebackConfig({ authMode: 'account' }), { authEnabled: false }),
      { status: 503, code: 'writeback_unconfigured' },
    );

    const cfg = writebackConfig({ authMode: 'account', keyHash: KEY_HASH });
    assert.deepEqual(
      checkWritebackAccess(cfg, { authEnabled: false }),
      { status: 403, code: 'key_invalid' },
    );
    assert.deepEqual(
      checkWritebackAccess(cfg, { authEnabled: false, key: 'Abcdef0123456780' }),
      { status: 403, code: 'key_invalid' },
    );
    assert.equal(checkWritebackAccess(cfg, { authEnabled: false, key: KEY }), null);
  });

  it('未登录返回 401', () => {
    assert.deepEqual(
      checkWritebackAccess(writebackConfig(), { authEnabled: true }),
      { status: 401, code: 'login_required' },
    );
  });

  it('非 user / administrator 组返回 403', () => {
    assert.deepEqual(
      checkWritebackAccess(writebackConfig(), { authEnabled: true, user: { name: 'guest', group: 'guest' } }),
      { status: 403, code: 'role_forbidden' },
    );
  });

  it('仅账号验证时 user 组放行', () => {
    assert.equal(
      checkWritebackAccess(writebackConfig(), { authEnabled: true, user: { name: 'u', group: 'user' } }),
      null,
    );
  });

  it('要求密钥但未配置时返回 503', () => {
    assert.deepEqual(
      checkWritebackAccess(writebackConfig({ authMode: 'account_and_key' }), {
        authEnabled: true,
        user: { name: 'admin', group: 'administrator' },
      }),
      { status: 503, code: 'writeback_unconfigured' },
    );
  });

  it('密钥错误返回 403，密钥正确放行', () => {
    const cfg = writebackConfig({ authMode: 'account_and_key', keyHash: KEY_HASH });
    const user = { name: 'admin', group: 'administrator' };
    assert.deepEqual(
      checkWritebackAccess(cfg, { authEnabled: true, user }),
      { status: 403, code: 'key_invalid' },
    );
    assert.deepEqual(
      checkWritebackAccess(cfg, { authEnabled: true, user, key: 'Abcdef0123456780' }),
      { status: 403, code: 'key_invalid' },
    );
    assert.equal(checkWritebackAccess(cfg, { authEnabled: true, user, key: KEY }), null);
  });

  it('开启鉴权且要求密钥时，只带密钥没有账号也不放行', () => {
    const cfg = writebackConfig({ authMode: 'account_and_key', keyHash: KEY_HASH });
    assert.deepEqual(
      checkWritebackAccess(cfg, { authEnabled: true, key: KEY }),
      { status: 401, code: 'login_required' },
    );
    assert.deepEqual(
      checkWritebackAccess(cfg, { authEnabled: true, key: KEY, user: { name: 'guest', group: 'guest' } }),
      { status: 403, code: 'role_forbidden' },
    );
  });
});
