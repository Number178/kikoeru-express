import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { connectSocket, waitForEvent, waitForAnyEvent } from '../helpers/socket';
import type { TestSocket } from '../helpers/socket';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('socket 扫描', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  const sockets: TestSocket[] = [];
  before(async () => { app = await startTestApp(); });
  after(async () => {
    for (const s of sockets) s.disconnect();
    await app.close();
  });

  it('连接后收到 success', async () => {
    const socket = await connectSocket(app.port);
    sockets.push(socket);
    assert.ok(socket, 'connectSocket 内部已等到 success');
  });

  it('PERFORM_LYRIC_SCAN 触发进程内作品扫描并以 SCAN_FINISHED 结束', async () => {
    await seedWorkWithTrack({ ...createSineWav(2), title: 'ScanWork', duration: 2 });
    const socket = await connectSocket(app.port);
    sockets.push(socket);

    const logs: unknown[] = [];
    socket.on('SCAN_MAIN_LOGS', (p) => logs.push(p));

    const finished = waitForEvent(socket, 'SCAN_FINISHED', 90000);
    socket.emit('PERFORM_LYRIC_SCAN', { rootFolders: ['test'] });
    const payload = await finished;
    assert.ok(payload !== undefined, 'SCAN_FINISHED 应携带 payload');

    // 进程内扫描队列也必须走增量协议：每条 SCAN_MAIN_LOGS 只带一条日志
    assert.ok(logs.length > 0, '应收到扫描日志');
    for (const item of logs) {
      const logPayload = item as { mainLogs?: unknown[]; append?: boolean };
      assert.equal(logPayload.append, true);
      assert.equal(Array.isArray(logPayload.mainLogs), true);
      assert.equal(logPayload.mainLogs!.length, 1);
    }
  });

  it('PERFORM_SCAN 通过 fork 子进程完成扫描', async () => {
    const socket = await connectSocket(app.port);
    sockets.push(socket);

    const done = waitForAnyEvent(socket, ['SCAN_FINISHED', 'SCAN_ERROR'], 120000);
    socket.emit('PERFORM_SCAN', { rootFolders: ['test'] });
    const result = await done;
    assert.equal(result.event, 'SCAN_FINISHED', 'fork 扫描应正常结束而不是报错');
  });
});
