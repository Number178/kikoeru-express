/** workScanQueue 的入队 / 子进程上报 / 批量取消分支。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import {
  requestWorkScan,
  enqueueAllWorksForScan,
  cancelBulkWorkScan,
  waitForWorkScanQueueIdle,
  getWorkScanQueueStatus,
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
});
