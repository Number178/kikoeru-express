/** workScanQueue 的入队 / 子进程上报 / 批量取消分支。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import {
  requestWorkScan,
  enqueueWorkScan,
  enqueueAllWorksForScan,
  cancelBulkWorkScan,
  waitForWorkScanQueueIdle,
  getWorkScanQueueStatus,
  getWorkScanLogs,
  normalizeWorkScanReason,
  SCAN_CHILD_ENV,
} from '../../src/filesystem/workScanQueue';

const ffmpegAvailable = hasFfmpeg();

describe('workScanQueue', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => {
    await waitForWorkScanQueueIdle();
    await app.close();
  });

  it('requestWorkScan 在扫描子进程里通过 IPC 上报', () => {
    const proc = process as unknown as { send?: (m: unknown) => boolean };
    const prevSend = proc.send;
    const prevEnv = process.env[SCAN_CHILD_ENV];
    const sent: unknown[] = [];
    proc.send = (m: unknown) => { sent.push(m); return true; };
    process.env[SCAN_CHILD_ENV] = '1';
    try {
      requestWorkScan([1, 2], 'manual-rescan');
      assert.equal(sent.length, 1);
      const payload = sent[0] as { event?: string; payload?: { workIds?: number[]; reason?: string } };
      assert.equal(payload.event, 'WORK_SCAN_NEEDED');
      assert.deepEqual(payload.payload?.workIds, [1, 2]);
      assert.equal(payload.payload?.reason, 'manual-rescan');
    } finally {
      if (prevSend === undefined) delete proc.send; else proc.send = prevSend;
      if (prevEnv === undefined) delete process.env[SCAN_CHILD_ENV]; else process.env[SCAN_CHILD_ENV] = prevEnv;
    }
  });

  it('requestWorkScan 对不存在的作品跳过', async () => {
    requestWorkScan(999999, 'manual-rescan');
    await waitForWorkScanQueueIdle();
    assert.equal(getWorkScanQueueStatus().busy, false);
  });

  it('requestWorkScan 对找不到媒体库的作品走 warn 分支', async () => {
    const orphan = await seedWorkWithTrack({
      workDir: 'wsq-orphan-' + Date.now().toString(36),
      relPath: 'x.wav',
      ext: '.wav',
      duration: 1,
      title: 'OrphanRoot',
      rootFolder: 'missing-root',
    });
    requestWorkScan(orphan.workId, 'manual-rescan');
    await waitForWorkScanQueueIdle();
    assert.equal(getWorkScanQueueStatus().busy, false);
  });

  it('cancelBulkWorkScan 在批量扫描进行中移除待扫作品', async () => {
    for (let i = 0; i < 4; i++) {
      await seedWorkWithTrack({ ...createSineWav(2), title: 'BulkWork' + i, duration: 2 });
    }
    const started = await enqueueAllWorksForScan(['test']);
    assert.equal(started.started, true);
    assert.ok(started.total >= 4);

    // 第一个作品已开始扫描（runQueue 卡在首个 await），其余仍在 pending
    const cancelled = cancelBulkWorkScan();
    assert.equal(cancelled.cancelled, true);
    assert.ok(cancelled.removed >= 1, '应移除队列中待扫作品');

    await waitForWorkScanQueueIdle();
    const status = getWorkScanQueueStatus();
    assert.equal(status.bulk.running, false);
    assert.equal(status.lastBulk?.cancelled, true);
  });

  it('cancelBulkWorkScan 无批量任务时返回未取消', () => {
    const res = cancelBulkWorkScan();
    assert.equal(res.cancelled, false);
    assert.equal(res.removed, 0);
  });

  it('normalizeWorkScanReason：合法值原样，非法值 unknown', () => {
    assert.equal(normalizeWorkScanReason('manual-rescan'), 'manual-rescan');
    assert.equal(normalizeWorkScanReason('unknown'), 'unknown');
    assert.equal(normalizeWorkScanReason('bogus'), 'unknown');
    assert.equal(normalizeWorkScanReason(undefined), 'unknown');
  });

  it('enqueueWorkScan：priority 把已在排队的作品提到队首', async () => {
    await waitForWorkScanQueueIdle();
    enqueueWorkScan([111111, 222222, 333333]);
    // runQueue 已同步 shift 第一个，pending = [222222, 333333]
    enqueueWorkScan(333333, { priority: true });
    enqueueWorkScan(222222, { priority: true });
    const pending = getWorkScanQueueStatus().pending.map((p) => p.id);
    assert.deepEqual(pending, [222222, 333333]);
    assert.ok(getWorkScanQueueStatus().pending.every((p) => typeof p.code === 'string'), 'pending 应带 code');
    await waitForWorkScanQueueIdle();
  });

  it('enqueueAllWorksForScan：批量进行中返回 started:false', async () => {
    await seedWorkWithTrack({ ...createSineWav(2), title: 'BulkTwice', duration: 2 });
    const first = await enqueueAllWorksForScan(['test']);
    assert.equal(first.started, true);
    const second = await enqueueAllWorksForScan(['test']);
    assert.equal(second.started, false);
    assert.match(second.message, /已在运行中/);
    cancelBulkWorkScan();
    await waitForWorkScanQueueIdle();
  });

  it('enqueueAllWorksForScan：范围内没有作品时 started:false', async () => {
    const res = await enqueueAllWorksForScan(['no-such-root-folder-xyz']);
    assert.equal(res.started, false);
    assert.equal(res.total, 0);
  });

  it('扫描时歌词状态变化会记一条日志', async () => {
    const fx = createSineWav(1);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'LyricStatusChange', duration: 1 });
    fs.writeFileSync(path.join(path.dirname(fx.absPath), 'lyric.lrc'), '[00:00.00]x');
    requestWorkScan(seeded.workId, 'manual-rescan');
    await waitForWorkScanQueueIdle();
    assert.ok(getWorkScanLogs().some((l) => l.message.includes('歌词状态发生改变')));
  });

  it('recent 记录超过上限时裁剪到 10 条', async () => {
    const ids = Array.from({ length: 14 }, (_, i) => 900000 + i);
    enqueueWorkScan(ids);
    await waitForWorkScanQueueIdle();
    assert.equal(getWorkScanQueueStatus().recent.length, 10);
  });

  it('enqueueAllWorksForScan：不传 rootFolders 时扫描全部媒体库', async () => {
    const res = await enqueueAllWorksForScan([]);
    assert.equal(res.started, true);
    cancelBulkWorkScan();
    await waitForWorkScanQueueIdle();
  });
});
