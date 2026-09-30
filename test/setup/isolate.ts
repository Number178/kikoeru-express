/**
 * 测试环境隔离（由 --require 预加载，先于任何业务模块执行）。
 *
 * fork 出来的扫描子进程会重新从磁盘读 config，所以隔离不能只改内存，
 * 必须落到「临时数据根 + 临时配置文件」：
 *   1. 选/复用临时目录，写入 <root>/config/config.json；
 *   2. 设 KIKOERU_DATA_DIR=<root>（config.ts 支持），子进程继承后落到同一环境；
 *   3. 清空 process.execArgv，避免 fork 子进程继承 --test/--require 而把 scanner.js 当测试跑。
 *
 * node --test 每个测试文件独立进程，本模块在每个进程各执行一次。
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.FREEZE_CONFIG_FILE = 'true';
process.env.KNEX_ENV = 'development';
process.env.NODE_ENV = 'test';
process.execArgv = [];

// 若已由父进程设置（fork 场景）则复用，避免子进程另建一套临时环境
const inheritedRoot = process.env.KIKOERU_DATA_DIR;
const createdHere = !inheritedRoot;
const root = inheritedRoot || path.join(
  os.tmpdir(),
  'kikoeru-test-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
);
process.env.KIKOERU_DATA_DIR = root;

export const TEST_ROOT = root;
export const TEST_MEDIA_ROOT = path.join(root, 'media');
export const TEST_DB_DIR = path.join(root, 'sqlite');
export const TEST_AUDIO_CACHE_DIR = path.join(TEST_DB_DIR, 'audio_cache');

fs.mkdirSync(TEST_MEDIA_ROOT, { recursive: true });
fs.mkdirSync(TEST_AUDIO_CACHE_DIR, { recursive: true });
const configDir = path.join(root, 'config');
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
  databaseFolderDir: TEST_DB_DIR,
  coverFolderDir: path.join(root, 'covers'),
  rootFolders: [{ name: 'test', type: 'local', path: TEST_MEDIA_ROOT }],
  dbUseDefaultPath: false,
  coverUseDefaultPath: false,
  enableFileWatcher: false,
  auth: false,
}, null, 2));

// 让业务模块读到上面的临时配置
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { config } = require('../../src/config');
config.databaseFolderDir = TEST_DB_DIR;
config.audioCacheFolderDir = TEST_AUDIO_CACHE_DIR;
config.rootFolders = [{ name: 'test', type: 'local', path: TEST_MEDIA_ROOT }];
config.dbUseDefaultPath = false;
config.coverUseDefaultPath = false;
config.enableFileWatcher = false;
config.auth = false;

if (createdHere) {
  process.on('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结果
    }
  });
}
