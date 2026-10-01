import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { config, setNewConfigValue, getSharedConfig, CREDENTIAL_PLACEHOLDER } from '../../src/config';
import type { OpenListRootFolder } from '../../src/config';

describe('config', () => {
  it('getSharedConfig 返回共享字段', () => {
    const shared = getSharedConfig();
    assert.equal(typeof shared.rewindSeekTime, 'number');
    assert.equal(typeof shared.forwardSeekTime, 'number');
  });

  it('setNewConfigValue 合并普通字段', () => {
    const prev = config.tagLanguage;
    setNewConfigValue({ tagLanguage: 'zh' });
    assert.equal(config.tagLanguage, 'zh');
    setNewConfigValue({ tagLanguage: prev });
  });

  it('不允许修改 md5secret / jwtsecret / production', () => {
    const md5secret = config.md5secret;
    const jwtsecret = config.jwtsecret;
    setNewConfigValue({ md5secret: 'hacked', jwtsecret: 'hacked', production: true });
    assert.equal(config.md5secret, md5secret);
    assert.equal(config.jwtsecret, jwtsecret);
    assert.notEqual(config.production, true);
  });

  it('非 openlist / 非占位符的 rootFolders 原样保留', () => {
    const saved = config.rootFolders;
    try {
      setNewConfigValue({ rootFolders: [{ name: 'local-x', path: '/x' } as never] });
      assert.equal(config.rootFolders[0].name, 'local-x');
    } finally {
      config.rootFolders = saved;
    }
  });

  it('openlist 媒体库的密码占位符会回填真实密码', () => {
    const saved = config.rootFolders;
    const folder = {
      name: 'test-open',
      type: 'openlist',
      url: 'http://example.com',
      basePath: '/',
      username: 'u',
      password: 'real-secret',
    } as OpenListRootFolder;
    try {
      config.rootFolders = [folder];
      setNewConfigValue({ rootFolders: [{ ...folder, password: CREDENTIAL_PLACEHOLDER }] });
      const after = config.rootFolders.find((rf) => rf.name === 'test-open') as OpenListRootFolder | undefined;
      assert.equal(after?.password, 'real-secret');
    } finally {
      config.rootFolders = saved;
    }
  });
});
