/** 主 config 模块分支：路径归一化、rootFolders 校验、production、setNewConfigValue 保护，以及无配置文件时的初始化（子进程）。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { config, fixSomeConfigParameter, setNewConfigValue } from '../../src/config';

const base = {
  coverFolderDir: './covers',
  databaseFolderDir: './sqlite',
  coverUseDefaultPath: false,
  dbUseDefaultPath: false,
  rootFolders: [] as unknown[],
  production: false,
};

function fix(overrides: Record<string, unknown>) {
  return fixSomeConfigParameter({ ...base, ...overrides } as never);
}

describe('config fixSomeConfigParameter', () => {
  it('相对路径转绝对路径', () => {
    const out = fix({ coverFolderDir: './relative-covers', databaseFolderDir: './relative-db' });
    assert.equal(path.isAbsolute(out.coverFolderDir), true);
    assert.equal(path.isAbsolute(out.databaseFolderDir), true);
  });

  it('coverUseDefaultPath / dbUseDefaultPath 覆盖为默认目录', () => {
    const out = fix({ coverUseDefaultPath: true, dbUseDefaultPath: true });
    assert.ok(out.coverFolderDir.endsWith('covers'));
    assert.ok(out.databaseFolderDir.endsWith('sqlite'));
  });

  it('rootFolders 过滤非法项并补齐 type', () => {
    const out = fix({
      rootFolders: [
        { path: '/x' }, // 缺 name
        { name: 'local-no-path' }, // local 缺 path
        { name: 'ol-bad', type: 'openlist' }, // openlist 缺 url/basePath
        { name: 'weird', type: 'ftp' }, // 不支持的 type
        { name: 'local-ok', path: '/data' },
        { name: 'ol-ok', type: 'openlist', url: 'http://x', basePath: '/' },
      ],
    });
    assert.deepEqual(out.rootFolders.map((rf) => rf.name), ['local-ok', 'ol-ok']);
    assert.equal((out.rootFolders[0] as { type?: string }).type, 'local');
    assert.equal((out.rootFolders[1] as { type?: string }).type, 'openlist');
  });

  it('production 时强制 auth 与 production', () => {
    const out = fix({ production: true });
    assert.equal(out.auth, true);
    assert.equal(out.production, true);
  });
});

describe('config setNewConfigValue 保护', () => {
  it('production 时不允许改 auth', () => {
    const prevProduction = config.production;
    const prevAuth = config.auth;
    try {
      config.production = true;
      setNewConfigValue({ auth: false });
      assert.equal(config.auth, prevAuth);
    } finally {
      config.production = prevProduction;
      config.auth = prevAuth;
    }
  });
});

describe('config 无配置文件初始化（子进程）', () => {
  it('缺少 config.json 时创建默认配置；IS_DOCKER 下 VoiceWork 使用容器路径', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kikoeru-cfg-'));
    const configModule = path.resolve(__dirname, '../../src/config.js');
    const script = `const c=require(${JSON.stringify(configModule)}); console.log('VOICEWORK=' + c.config.voiceWorkDefaultPath);`;
    const env = { ...process.env, KIKOERU_DATA_DIR: tmp, IS_DOCKER: '1' };
    delete (env as Record<string, string | undefined>).FREEZE_CONFIG_FILE;
    try {
      const res = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      assert.ok(fs.existsSync(path.join(tmp, 'config', 'config.json')), '应创建 config.json');
      assert.match(res.stdout, /VOICEWORK=\/usr\/src\/kikoeru\/VoiceWork/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
