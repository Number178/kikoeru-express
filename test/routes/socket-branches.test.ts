/** socket 的 ON_SCANNER_PAGE 回放分支（主进程批量扫描中）。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { connectSocket, waitForEvent } from '../helpers/socket';
import type { TestSocket } from '../helpers/socket';
import { createSineWav } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { enqueueAllWorksForScan, waitForWorkScanQueueIdle } from '../../src/filesystem/workScanQueue';

describe('socket 分支', () => {
  let app: TestApp;
  const sockets: TestSocket[] = [];
  before(async () => { app = await startTestApp(); });
  after(async () => {
    for (const s of sockets) s.disconnect();
    await waitForWorkScanQueueIdle();
    await app.close();
  });

  it('批量扫描进行中 ON_SCANNER_PAGE 回放 SCAN_INIT_STATE', async () => {
    for (let i = 0; i < 3; i++) {
      await seedWorkWithTrack({ ...createSineWav(2), title: 'BulkInit' + i, duration: 2 });
    }
    const socket = await connectSocket(app.port);
    sockets.push(socket);

    const state = waitForEvent(socket, 'SCAN_INIT_STATE', 10000);
    await enqueueAllWorksForScan(['test']);
    socket.emit('ON_SCANNER_PAGE');

    const payload = await state;
    assert.ok(payload !== undefined, 'SCAN_INIT_STATE 应携带 payload');
  });
});
