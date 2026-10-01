/**
 * scanner 编排入口（performCleanup / performCoverScan / performUpdate）的主进程集成测试。
 * 这些函数以 process.exit 结尾，这里把 process.exit 与 db.knex.destroy 临时替换掉再调用。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { seedWorkWithTrack } from '../helpers/db';
import { knex } from '../../src/database/db';
import {
  performCleanup,
  performCoverScan,
  performUpdate,
  fixVADatabase,
  tryProcessFolderListParallel,
} from '../../src/filesystem/scannerModules';
import { idNumberToCode } from '../../src/filesystem/idConverter';
import { getProvider } from '../../src/filesystem/backend/registry';
import { waitForWorkScanQueueIdle } from '../../src/filesystem/workScanQueue';
import { updateLock } from '../../src/upgrade';
import { nameToUUID } from '../../src/scraper/utils';
import { config } from '../../src/config';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
import type { ScanFolder } from '../../src/filesystem/utils';

/** 调用以 process.exit 结尾的编排函数：拦截 exit / destroy，返回退出码。 */
async function runInterceptingExit(fn: () => Promise<void>): Promise<number | undefined> {
  const originalExit = process.exit;
  const originalDestroy = Object.getOwnPropertyDescriptor(knex, 'destroy');
  let code: number | undefined;
  (process as unknown as { exit: (c?: number) => void }).exit = (c?: number) => {
    code = c;
    throw new Error('__test_exit__');
  };
  // knex.destroy 是只读但可配置的自身属性，用 defineProperty 覆盖
  Object.defineProperty(knex, 'destroy', { value: async () => {}, configurable: true, writable: true });
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__test_exit__') throw err;
  } finally {
    process.exit = originalExit;
    if (originalDestroy) Object.defineProperty(knex, 'destroy', originalDestroy);
  }
  return code;
}

describe('scanner 编排入口', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => {
    await waitForWorkScanQueueIdle();
    await app.close();
  });

  it('performCleanup：未限定范围且不清理孤儿 → 无可清理对象，exit(0)', async () => {
    delete process.env.KIKOERU_SCAN_ROOT_FOLDERS;
    delete process.env.KIKOERU_SCAN_ALL_ROOT_FOLDERS;
    delete process.env.KIKOERU_SCAN_INCLUDE_ORPHANS;
    const code = await runInterceptingExit(() => performCleanup());
    assert.equal(code, 0);
  });

  it('performCleanup：文件夹存在则保留，缺失则移除并 exit(0)', async () => {
    const existingDir = 'orchestrator-existing/RJ100001';
    fs.mkdirSync(path.join(TEST_MEDIA_ROOT, existingDir), { recursive: true });
    fs.writeFileSync(path.join(TEST_MEDIA_ROOT, existingDir, 'a.mp3'), 'x');
    const existing = await seedWorkWithTrack({ workDir: existingDir, relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    const missing = await seedWorkWithTrack({ workDir: 'orchestrator-missing/RJ100002', relPath: 'a.mp3', ext: '.mp3', duration: 1 });

    const exitKept = await runInterceptingExit(() => performCleanup(existing.workId));
    assert.equal(exitKept, 0);
    assert.ok(await knex('t_work').where('id', '=', existing.workId).first(), '存在的作品应保留');

    const exitRemoved = await runInterceptingExit(() => performCleanup(missing.workId));
    assert.equal(exitRemoved, 0);
    assert.equal(await knex('t_work').where('id', '=', missing.workId).first(), undefined, '缺失的作品应移除');
  });

  it('performCoverScan：自定义作品跳过并 exit(0)', async () => {
    const seeded = await seedWorkWithTrack({ workDir: 'orchestrator-cover/RJ100003', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    await knex('t_work').where('id', '=', seeded.workId).update({ is_custom_meta: 1 });

    const code = await runInterceptingExit(() => performCoverScan(seeded.workId));
    assert.equal(code, 0);
  });

  it('performCoverScan：封面文件齐全时跳过并 exit(0)', async () => {
    const seeded = await seedWorkWithTrack({ workDir: 'orchestrator-cover-full/RJ100004', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    const rjcode = idNumberToCode(seeded.workId);
    fs.mkdirSync(config.coverFolderDir, { recursive: true });
    for (const type of ['main', 'sam', '240x240']) {
      fs.writeFileSync(path.join(config.coverFolderDir, `${rjcode}_img_${type}.jpg`), 'x');
    }

    const code = await runInterceptingExit(() => performCoverScan(seeded.workId));
    assert.equal(code, 0);
  });

  it('performUpdate：自定义元数据作品被跳过 → exit(1)', async () => {
    await knex('t_work').del();
    const seeded = await seedWorkWithTrack({ workDir: 'orchestrator-update/RJ100005', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    await knex('t_work').where('id', '=', seeded.workId).update({ is_custom_meta: 1 });

    const code = await runInterceptingExit(() => performUpdate({}));
    assert.equal(code, 1);
  });

  it('performUpdate：无作品时 failed=0，不退出', async () => {
    await knex('t_work').del();
    const code = await runInterceptingExit(() => performUpdate({}));
    assert.equal(code, undefined);
  });

  it('performCoverScan：未指定 workId 时按范围扫描', async () => {
    await knex('t_work').del();
    const seeded = await seedWorkWithTrack({ workDir: 'orchestrator-cover-any/RJ100007', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    await knex('t_work').where('id', '=', seeded.workId).update({ is_custom_meta: 1 });

    const code = await runInterceptingExit(() => performCoverScan());
    assert.equal(code, 0);
  });

  it('tryProcessFolderListParallel：默认处理器走 processFolderLimited', async () => {
    const code = 'CC55667788';
    const dir = path.join(TEST_MEDIA_ROOT, code);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'audio.mp3'), 'x');

    const provider = getProvider('test');
    const folder: ScanFolder = { provider, rootFolderName: 'test', relativePath: code, code };
    const counts = await tryProcessFolderListParallel([folder]);
    assert.equal(counts.added, 1);
  });

  it('fixVADatabase：锁存在时执行声优修复并移除锁', async () => {
    await knex('t_work').del();
    await knex('r_va_work').del();
    const seeded = await seedWorkWithTrack({ workDir: 'orchestrator-va/RJ100008', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    await knex('t_work').where('id', '=', seeded.workId).update({ is_custom_meta: 1 });
    const vaId = nameToUUID('かの仔');
    await knex('t_va').insert({ id: vaId, name: 'かの仔' }).onConflict('id').ignore();
    await knex('r_va_work').insert({ va_id: vaId, work_id: seeded.workId });

    updateLock.createLockFile({ fixVA: true });
    const ok = await fixVADatabase();
    assert.equal(ok, true);
    assert.equal(updateLock.isLockFilePresent, false);
  });

  it('performCleanup：限定媒体库范围时记录范围，exit(0)', async () => {
    process.env.KIKOERU_SCAN_ROOT_FOLDERS = 'test';
    try {
      const code = await runInterceptingExit(() => performCleanup());
      assert.equal(code, 0);
    } finally {
      delete process.env.KIKOERU_SCAN_ROOT_FOLDERS;
    }
  });

  it('performCleanup：config.rootFolders 为空时回退空数组', async () => {
    const original = config.rootFolders;
    (config as unknown as { rootFolders: unknown }).rootFolders = undefined;
    try {
      const code = await runInterceptingExit(() => performCleanup());
      assert.equal(code, 0);
    } finally {
      (config as unknown as { rootFolders: unknown }).rootFolders = original;
    }
  });

  it('performCleanup：includeOrphanWorks 为真时记录孤儿范围', async () => {
    process.env.KIKOERU_SCAN_INCLUDE_ORPHANS = '1';
    try {
      const code = await runInterceptingExit(() => performCleanup());
      assert.equal(code, 0);
    } finally {
      delete process.env.KIKOERU_SCAN_INCLUDE_ORPHANS;
    }
  });

  it('performCleanup：process.send 存在时等待 IPC flush', async () => {
    const originalSend = process.send;
    const sent: unknown[] = [];
    (process as unknown as { send: (m: unknown, h?: unknown, o?: unknown, cb?: (err: Error | null) => void) => boolean }).send =
      (m, _h, _o, cb) => { sent.push(m); cb?.(null); return true; };
    try {
      delete process.env.KIKOERU_SCAN_ROOT_FOLDERS;
      delete process.env.KIKOERU_SCAN_ALL_ROOT_FOLDERS;
      delete process.env.KIKOERU_SCAN_INCLUDE_ORPHANS;
      const code = await runInterceptingExit(() => performCleanup());
      assert.equal(code, 0);
      assert.ok(sent.some((m) => (m as { event?: string }).event === 'SCAN_FLUSH_ACK'));
    } finally {
      process.send = originalSend;
    }
  });
});
