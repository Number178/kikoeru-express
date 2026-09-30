/**
 * 测试环境隔离（由 node --require 预加载，先于任何业务模块执行）。
 *
 * 为什么需要：
 *  - src/config.ts 在 import 期就读取真实 config/config.json 与 ./sqlite；
 *  - src/database/knexfile.ts 在 import 期用 config.databaseFolderDir 拼出 sqlite 文件路径。
 * 所以必须在业务模块被 require 之前，把 config 的数据目录改到临时目录，避免污染开发数据。
 *
 * node --test 每个测试文件都是独立子进程，本模块会在每个进程各执行一次，
 * 于是每个测试文件天然拥有一套独立的临时数据库 / 缓存 / 媒体库。
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

// 这两个 env 必须在 require('../../src/config') 之前设置：
//  - FREEZE_CONFIG_FILE：禁止把测试配置写回磁盘；
//  - KNEX_ENV：knex 连接在 import 期按它取配置，指向 development，
//    否则 NODE_ENV=test 会取到不存在的 knexConnections['test']。
process.env.FREEZE_CONFIG_FILE = 'true';
process.env.KNEX_ENV = 'development';
process.env.NODE_ENV = 'test';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { config } = require('../../src/config');

const runId = String(process.pid) + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
export const TEST_ROOT = path.join(os.tmpdir(), 'kikoeru-test-' + runId);
export const TEST_MEDIA_ROOT = path.join(TEST_ROOT, 'media');
export const TEST_DB_DIR = path.join(TEST_ROOT, 'sqlite');
export const TEST_AUDIO_CACHE_DIR = path.join(TEST_DB_DIR, 'audio_cache');

fs.mkdirSync(TEST_MEDIA_ROOT, { recursive: true });
fs.mkdirSync(TEST_AUDIO_CACHE_DIR, { recursive: true });

// 重定向所有数据目录到临时目录
config.databaseFolderDir = TEST_DB_DIR;
config.lyricFolderDir = path.join(TEST_DB_DIR, 'lyrics');
config.transcodeFolderDir = path.join(TEST_DB_DIR, 'transcode');
config.transcodeTempFolderDir = path.join(TEST_DB_DIR, 'transcode', 'temp');
config.audioCacheFolderDir = TEST_AUDIO_CACHE_DIR;
config.persistentLUFSCachePath = path.join(TEST_DB_DIR, 'LUFSCache.json');
config.coverFolderDir = path.join(TEST_ROOT, 'covers');
// 避免任何逻辑再按“默认路径”把目录改回仓库内的 ./sqlite / ./covers
config.dbUseDefaultPath = false;
config.coverUseDefaultPath = false;
config.enableFileWatcher = false;
config.auth = false;
// 只保留一个指向临时目录的本地媒体库
config.rootFolders = [{ name: 'test', type: 'local', path: TEST_MEDIA_ROOT }];

process.on('exit', () => {
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    // 清理失败不影响测试结果
  }
});
