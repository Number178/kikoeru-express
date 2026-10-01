/** fileWatcher 内部逻辑单测：目录判断、已有作品迁移、防抖、事件过滤、监听容错、停止清理。 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { knex } from '../../src/database/db';
import { config } from '../../src/config';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
import { codeToIdNumber } from '../../src/filesystem/idConverter';
import { getProvider } from '../../src/filesystem/backend/registry';
import { waitForWorkScanQueueIdle } from '../../src/filesystem/workScanQueue';
import {
  debounceDelayMs,
  pendingFolderChanges,
  getDepth,
  buildIgnorePatterns,
  isDirectory,
  isWithinDepthLimit,
  isValidFolderEvent,
  handleFolderAdd,
  handleExistingWork,
  collectFolderChange,
  normalizeAndGetUniqueCodes,
  flushPendingChanges,
  scheduleDebounceFlush,
  processWatcherEvents,
  watchRootFolder,
  stopWatcher,
} from '../../src/filesystem/fileWatcher';

/** 插入一条 id 明确等于 codeToIdNumber(code) 的 t_work（真实系统的 id 即番号换算值）。 */
async function seedWorkWithId(code: string, dir: string): Promise<number> {
  const id = codeToIdNumber(code);
  const [circleId] = await knex('t_circle').insert({ name: 'fw-circle-' + id });
  await knex('t_work').insert({
    id,
    root_folder: 'test',
    dir,
    title: 'fw',
    circle_id: circleId,
    lyric_status: '',
    original_work_id: 0,
    track_max_seq: 0,
  });
  return id;
}

describe('fileWatcher internals', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => {
    stopWatcher();
    config.fileWatcherDebounceMs = 10 * 1000;
    await waitForWorkScanQueueIdle();
    await app.close();
  });
  beforeEach(() => { pendingFolderChanges.clear(); });

  it('debounceDelayMs：合法值直接用，非法值用默认', () => {
    const original = config.fileWatcherDebounceMs;
    try {
      config.fileWatcherDebounceMs = 123;
      assert.equal(debounceDelayMs(), 123);
      config.fileWatcherDebounceMs = 0;
      assert.equal(debounceDelayMs(), 0);
      config.fileWatcherDebounceMs = -1;
      assert.equal(debounceDelayMs(), 10 * 1000);
      config.fileWatcherDebounceMs = 'x' as unknown as number;
      assert.equal(debounceDelayMs(), 10 * 1000);
    } finally {
      config.fileWatcherDebounceMs = original;
    }
  });

  it('getDepth / buildIgnorePatterns / isWithinDepthLimit / isValidFolderEvent', () => {
    assert.equal(getDepth('/a/b', '/a/b'), 1); // 相对路径为空串，split 后长度为 1（沿用旧行为）
    assert.equal(getDepth('/a/b', path.join('/a/b', 'c', 'd')), 2);
    const patterns = buildIgnorePatterns(2);
    assert.equal(patterns.length, 4);
    assert.ok(patterns[3].includes('**'));
    assert.equal(isWithinDepthLimit('/a', path.join('/a', 'x'), 1), true);
    assert.equal(isWithinDepthLimit('/a', path.join('/a', 'x', 'y'), 1), false);
    assert.equal(isValidFolderEvent({ type: 'create', path: '/x' }), true);
    assert.equal(isValidFolderEvent({ type: 'update', path: '/x' }), true);
    assert.equal(isValidFolderEvent({ type: 'delete', path: '/x' }), false);
  });

  it('isDirectory：目录 true，不存在的路径 false', () => {
    const dir = path.join(TEST_MEDIA_ROOT, 'fw-dir');
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(isDirectory(dir), true);
    assert.equal(isDirectory(path.join(TEST_MEDIA_ROOT, 'fw-does-not-exist')), false);
  });

  it('handleExistingWork：原文件夹不存在 → 更新为新路径', async () => {
    const id = await seedWorkWithId('RJ300001', 'fw-old/RJ300001');
    await handleExistingWork('test', 'RJ300001', 'fw-new/RJ300001', { root_folder: 'test', dir: 'fw-old/RJ300001' });
    const row = await knex('t_work').where('id', '=', id).first();
    assert.equal(row.dir, 'fw-new/RJ300001');
  });

  it('handleExistingWork：原文件夹仍存在 → 不改库', async () => {
    const dir = 'fw-exists/RJ300002';
    fs.mkdirSync(path.join(TEST_MEDIA_ROOT, dir), { recursive: true });
    const id = await seedWorkWithId('RJ300002', dir);
    await handleExistingWork('test', 'RJ300002', 'fw-other/RJ300002', { root_folder: 'test', dir });
    const row = await knex('t_work').where('id', '=', id).first();
    assert.equal(row.dir, dir);
  });

  it('handleExistingWork：媒体库不存在（provider null）→ 视为不存在并更新', async () => {
    const id = await seedWorkWithId('RJ300003', 'fw-noprov/RJ300003');
    await handleExistingWork('test', 'RJ300003', 'fw-new3/RJ300003', { root_folder: 'no-such-lib', dir: 'x' });
    const row = await knex('t_work').where('id', '=', id).first();
    assert.equal(row.dir, 'fw-new3/RJ300003');
  });

  it('handleExistingWork：exists 抛错 → 保守视为存在，不改库', async () => {
    const dir = 'fw-throw/RJ300004';
    const id = await seedWorkWithId('RJ300004', dir);
    const provider = getProvider('test');
    const original = provider.exists;
    (provider as unknown as { exists: () => Promise<boolean> }).exists = async () => { throw new Error('net boom'); };
    try {
      await handleExistingWork('test', 'RJ300004', 'fw-new4/RJ300004', { root_folder: 'test', dir });
    } finally {
      (provider as unknown as { exists: typeof original }).exists = original;
    }
    const row = await knex('t_work').where('id', '=', id).first();
    assert.equal(row.dir, dir);
  });

  it('handleFolderAdd：已有作品走 handleExistingWork', async () => {
    const id = await seedWorkWithId('RJ300005', 'fw-add-old/RJ300005');
    await handleFolderAdd('test', 'RJ300005', 'fw-add-new/RJ300005', 'update');
    const row = await knex('t_work').where('id', '=', id).first();
    assert.equal(row.dir, 'fw-add-new/RJ300005');
  });

  it('collectFolderChange / normalizeAndGetUniqueCodes：忽略非作品并按 code 去重', () => {
    collectFolderChange('test', 'RJ300006', 'create');
    collectFolderChange('test', 'sub/RJ300006', 'update'); // 同 code，去重
    collectFolderChange('test', 'not-a-work', 'create'); // 非作品，忽略
    const codes = normalizeAndGetUniqueCodes();
    assert.equal(codes.length, 1);
    assert.equal(codes[0].code, 'RJ300006');
    assert.equal(codes[0].rootFolderName, 'test');
    assert.equal(pendingFolderChanges.size, 0);
  });

  it('flushPendingChanges：无待处理项直接返回', async () => {
    await flushPendingChanges();
    assert.equal(pendingFolderChanges.size, 0);
  });

  it('scheduleDebounceFlush：重复调用清理旧定时器，stopWatcher 清理', () => {
    const original = config.fileWatcherDebounceMs;
    config.fileWatcherDebounceMs = 100000; // 足够长，避免测试期间触发
    try {
      scheduleDebounceFlush();
      scheduleDebounceFlush(); // 覆盖 clearTimeout 分支
      stopWatcher(); // 覆盖 debounceTimer 非空分支
    } finally {
      config.fileWatcherDebounceMs = original;
    }
  });

  it('processWatcherEvents：跳过非法/非目录/超深事件，收集合法事件', async () => {
    const originalDebounce = config.fileWatcherDebounceMs;
    const originalDepth = config.scannerMaxRecursionDepth;
    config.fileWatcherDebounceMs = 100000;
    config.scannerMaxRecursionDepth = 1;
    const root = path.join(TEST_MEDIA_ROOT, 'fw-events');
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    const deep = path.join(root, 'a', 'b', 'c', 'd', 'e', 'f');
    fs.mkdirSync(deep, { recursive: true });
    try {
      await processWatcherEvents({ name: 'test', path: root }, [
        { type: 'delete', path: path.join(root, 'sub') }, // 非法事件类型
        { type: 'create', path: path.join(root, 'nope') }, // 不是目录
        { type: 'create', path: deep }, // 超过深度
        { type: 'create', path: path.join(root, 'sub') }, // 合法（深度 1）
      ]);
      assert.equal(pendingFolderChanges.size, 1);
    } finally {
      stopWatcher();
      config.fileWatcherDebounceMs = originalDebounce;
      config.scannerMaxRecursionDepth = originalDepth;
    }
  });

  it('watchRootFolder：subscribe 回调错误与同步抛错都不崩', async () => {
    const errorSubscribe = ((_p: string, cb: (err: Error | null, events: unknown[]) => void) => {
      cb(new Error('watch boom'), []);
      return { unsubscribe: async () => {} };
    }) as never;
    await watchRootFolder({ name: 'test', path: TEST_MEDIA_ROOT }, errorSubscribe);

    const throwSubscribe = (() => { throw new Error('sync boom'); }) as never;
    await watchRootFolder({ name: 'test', path: TEST_MEDIA_ROOT }, throwSubscribe);
  });
});
