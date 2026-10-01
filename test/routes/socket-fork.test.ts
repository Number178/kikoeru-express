/** socket fork 分支：stub child_process.fork，覆盖 ON_SCANNER_PAGE/message/exit/KILL 与各 fork 事件。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import childProcess from 'child_process';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { connectSocket, waitForEvent } from '../helpers/socket';
import type { TestSocket } from '../helpers/socket';
import * as workScanQueue from '../../src/filesystem/workScanQueue';

class FakeChild extends EventEmitter {
  sent: unknown[] = [];
  send(message: unknown): void { this.sent.push(message); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('socket fork 分支', () => {
  let app: TestApp;
  let socket: TestSocket;
  let fake: FakeChild | null = null;
  let forkCalls: Array<{ module: string; args: unknown[] }> = [];

  const originalFork = childProcess.fork;
  const originalEnqueueAll = workScanQueue.enqueueAllWorksForScan;

  before(async () => {
    app = await startTestApp();
    (childProcess as unknown as { fork: (m: string, a?: unknown[], o?: unknown) => FakeChild }).fork =
      (m: string, a?: unknown[]) => {
        forkCalls.push({ module: m, args: a || [] });
        fake = new FakeChild();
        return fake;
      };
    socket = await connectSocket(app.port);
  });
  after(async () => {
    socket.disconnect();
    (childProcess as unknown as { fork: typeof originalFork }).fork = originalFork;
    (workScanQueue as unknown as { enqueueAllWorksForScan: typeof originalEnqueueAll }).enqueueAllWorksForScan = originalEnqueueAll;
    await app.close();
  });

  async function forkOnce(event: string, payload?: unknown): Promise<FakeChild> {
    forkCalls = [];
    socket.emit(event, payload);
    await sleep(50);
    const child = fake;
    assert.ok(child, 'fork 应被调用: ' + event);
    child!.emit('exit', 0); // 重置 scanner
    await sleep(20);
    return child!;
  }

  it('PERFORM_SCAN + ON_SCANNER_PAGE + WORK_SCAN_NEEDED + SCAN_FINISHED/exit', async () => {
    const child = await forkOnce('PERFORM_SCAN', { rootFolders: ['test'] });
    // 此时 scanner 被 exit 重置；再 fork 一次以覆盖 ON_SCANNER_PAGE 的 scanner.send 分支
    socket.emit('PERFORM_SCAN', { rootFolders: ['test'] });
    await sleep(50);
    const current = fake!;
    assert.notEqual(current, child);

    socket.emit('ON_SCANNER_PAGE');
    await sleep(50);
    assert.deepEqual(current.sent, [{ emit: 'SCAN_INIT_STATE' }]);

    // WORK_SCAN_NEEDED 消息不会广播（覆盖 75-78）
    current.emit('message', { event: workScanQueue.WORK_SCAN_NEEDED_EVENT, payload: { workIds: [123456], reason: 'test' } });
    // SCAN_FINISHED 标记 finished，再 exit(code) 走 else if (code)（覆盖 96-98）
    current.emit('message', { event: 'SCAN_FINISHED' });
    current.emit('exit', 1);
    await sleep(20);
  });

  it('子进程未发 SCAN_FINISHED 就 exit：code 有 → SCAN_ERROR，code 无 → SCAN_FINISHED', async () => {
    socket.emit('PERFORM_SCAN', { rootFolders: ['test'] });
    await sleep(50);
    const c1 = fake!;
    const errEvt = waitForEvent(socket, 'SCAN_ERROR', 5000);
    c1.emit('exit', 1);
    await errEvt;

    socket.emit('PERFORM_SCAN', { rootFolders: ['test'] });
    await sleep(50);
    const c2 = fake!;
    const finEvt = waitForEvent(socket, 'SCAN_FINISHED', 5000);
    c2.emit('exit', 0);
    await finEvt;
  });

  it('PERFORM_UPDATE / PERFORM_COVER_SCAN / PERFORM_CLEANUP 各自 fork 对应模块', async () => {
    await forkOnce('PERFORM_UPDATE');
    assert.ok(forkCalls.some((c) => c.module.includes('updater.js')), '应 fork updater');

    await forkOnce('PERFORM_COVER_SCAN');
    assert.ok(forkCalls.some((c) => c.module.includes('coverScanner.js')), '应 fork coverScanner');

    await forkOnce('PERFORM_CLEANUP', { includeOrphanWorks: true, allRootFolders: true });
    assert.ok(forkCalls.some((c) => c.module.includes('cleanupScanner.js')), '应 fork cleanupScanner');
  });

  it('KILL_SCAN_PROCESS 向 scanner 发送 exit', async () => {
    socket.emit('PERFORM_SCAN', { rootFolders: ['test'] });
    await sleep(50);
    const child = fake!;
    socket.emit('KILL_SCAN_PROCESS');
    await sleep(50);
    assert.deepEqual(child.sent[child.sent.length - 1], { exit: 1 });
    child.emit('exit', 0);
    await sleep(20);
  });

  it('PERFORM_LYRIC_SCAN：未启动回 SCAN_FINISHED / 启动失败回 SCAN_ERROR', async () => {
    const mutable = workScanQueue as unknown as { enqueueAllWorksForScan: (...a: unknown[]) => Promise<{ started: boolean; message: string }> };
    mutable.enqueueAllWorksForScan = async () => ({ started: false, message: '已在运行' });
    const fin = waitForEvent(socket, 'SCAN_FINISHED', 5000);
    socket.emit('PERFORM_LYRIC_SCAN');
    await fin;

    mutable.enqueueAllWorksForScan = async () => { throw new Error('enqueue boom'); };
    const err = waitForEvent(socket, 'SCAN_ERROR', 5000);
    socket.emit('PERFORM_LYRIC_SCAN');
    await err;
  });
});
