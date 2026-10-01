/** fileWatcher 真实监听：用 @parcel/watcher 监听临时媒体库，新建作品文件夹后防抖入库。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { knex } from '../../src/database/db';
import { waitFor } from '../helpers/wait';
import { startWatcher, stopWatcher } from '../../src/filesystem/fileWatcher';
import { config } from '../../src/config';
import { waitForWorkScanQueueIdle } from '../../src/filesystem/workScanQueue';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

describe('fileWatcher 实时监听', () => {
  let app: TestApp;
  before(async () => {
    app = await startTestApp();
    // 测试里把防抖从默认 10s 调小，避免整条用例卡在防抖上
    config.fileWatcherDebounceMs = 200;
    // macOS 上 /var 是符链接到 /private/var，@parcel/watcher 回报的是真实路径；
    // 统一成 realpath，避免 path.relative 算出超深相对路径被深度限制丢弃。
    config.rootFolders = config.rootFolders.map((rf) =>
      rf.type === 'openlist' ? rf : { ...rf, path: fs.realpathSync(rf.path) },
    ) as unknown as typeof config.rootFolders;
    await startWatcher();
  });
  after(async () => {
    await stopWatcher();
    await waitForWorkScanQueueIdle();
    await app.close();
  });

  it('新建 CC 作品文件夹后防抖触发入库', { timeout: 30000 }, async () => {
    const beforeCount = Number((await knex('t_work').count('id as c').first())?.c ?? 0);

    const parent = path.join(TEST_MEDIA_ROOT, 'watched');
    fs.mkdirSync(parent, { recursive: true });
    // 等 @parcel/watcher 就绪后再创建作品目录
    await new Promise((r) => setTimeout(r, 500));
    const folder = path.join(parent, 'CC11223344');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'a.lrc'), '[00:00.00]x');

    await waitFor(async () => {
      const count = Number((await knex('t_work').count('id as c').first())?.c ?? 0);
      return count > beforeCount;
    }, { timeoutMs: 10000, intervalMs: 100, description: '等待 fileWatcher 防抖后入库' });

    assert.ok(true, '防抖结束后应新增作品');
  });
});
