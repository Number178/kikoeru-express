/**
 * 测试环境隔离（由 --require 预加载）。
 *
 * 关键点：node --test 的**父进程**也会加载本模块，而父进程设置的环境变量会被
 * 所有测试文件子进程继承。若父进程也建临时目录并设 KIKOERU_DATA_DIR，所有测试
 * 文件就会共用同一套临时 DB / 媒体库，互相污染。
 * 因此只在「测试文件子进程」里建立临时环境（test runner 会注入 NODE_TEST_CONTEXT）。
 *
 * 隔离方式（支持 fork 子进程）：
 *   1. 写 <root>/config/config.json，把 DB / 缓存 / covers 全放临时目录；
 *   2. 设 KIKOERU_DATA_DIR=<root>（config.ts 支持），fork 出的扫描子进程继承后落到同一环境；
 *   3. 清空 process.execArgv，避免 fork 子进程继承 --test/--require 而把 scanner.js 当测试跑。
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.FREEZE_CONFIG_FILE = 'true';
process.env.KNEX_ENV = 'development';
process.env.NODE_ENV = 'test';

const isTestChild = Boolean(process.env.NODE_TEST_CONTEXT);

let root = '';
if (isTestChild) {
  // fork 子进程不能继承测试运行器参数
  process.execArgv = [];

  root = process.env.KIKOERU_DATA_DIR || path.join(
    os.tmpdir(),
    'kikoeru-test-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
  );
  process.env.KIKOERU_DATA_DIR = root;

  const mediaRoot = path.join(root, 'media');
  const dbDir = path.join(root, 'sqlite');
  const audioCacheDir = path.join(dbDir, 'audio_cache');
  fs.mkdirSync(mediaRoot, { recursive: true });
  fs.mkdirSync(audioCacheDir, { recursive: true });
  const configDir = path.join(root, 'config');
  fs.mkdirSync(configDir, { recursive: true });

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pkgVersion = require('../../package.json').version as string;
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    version: pkgVersion,
    databaseFolderDir: dbDir,
    coverFolderDir: path.join(root, 'covers'),
    rootFolders: [{ name: 'test', type: 'local', path: mediaRoot }],
    dbUseDefaultPath: false,
    coverUseDefaultPath: false,
    enableFileWatcher: false,
    auth: false,
  }, null, 2));

  // 让业务模块读到上面的临时配置
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { config } = require('../../src/config');
  config.databaseFolderDir = dbDir;
  config.audioCacheFolderDir = audioCacheDir;
  config.rootFolders = [{ name: 'test', type: 'local', path: mediaRoot }];
  config.dbUseDefaultPath = false;
  config.coverUseDefaultPath = false;
  config.enableFileWatcher = false;
  config.auth = false;

  process.on('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结果
    }
  });
}

export const TEST_ROOT = root;
export const TEST_MEDIA_ROOT = root ? path.join(root, 'media') : '';
export const TEST_DB_DIR = root ? path.join(root, 'sqlite') : '';
export const TEST_AUDIO_CACHE_DIR = root ? path.join(root, 'sqlite', 'audio_cache') : '';
