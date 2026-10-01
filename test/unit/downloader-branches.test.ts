/** ResilientDownloader 未覆盖分支：HEAD 失败、全部重试失败、流中停止、清理异常与格式化。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import http from 'http';
import ResilientDownloader from '../../src/routes/utils/downloader';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { TEST_ROOT } from '../setup/isolate';

const BODY = Buffer.from('0123456789abcdef');

function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<MockServer> {
  return startMockServer(handler);
}

function headOk(res: http.ServerResponse): void {
  res.writeHead(200, { 'accept-ranges': 'bytes', 'content-length': BODY.length });
  res.end();
}

describe('ResilientDownloader 分支补充', () => {
  let tempDir: string;
  // downloader 在失败分支会把整个 AxiosError 打进 console，超大 stdout 会触发 node:test 的
  // "Unable to deserialize cloned data" 环境 bug；这里在本文件内静音 console。
  const originalConsole = { log: console.log, warn: console.warn, error: console.error };
  before(() => {
    tempDir = fs.mkdtempSync(path.join(TEST_ROOT || '/tmp', 'dl2-'));
    console.log = () => {};
    console.warn = () => {};
    console.error = () => {};
  });
  after(() => {
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function makeDl(over: Record<string, unknown> = {}): ResilientDownloader {
    const dl = new ResilientDownloader({ tempDir, taskInfo: { stop: false }, ...over } as never);
    dl.on('error', () => { /* 吃掉 error 事件避免 EventEmitter 抛错 */ });
    return dl;
  }

  it('_formatBytes：Bytes/GB，_getExistingSize 异常时回 0', () => {
    const dl = makeDl();
    assert.equal(dl._formatBytes(10), '10 Bytes');
    assert.match(dl._formatBytes(5 * 1024 * 1024 * 1024), /GB$/);

    const file = path.join(tempDir, 'size.tmp');
    fs.writeFileSync(file, 'x');
    const originalStat = fs.statSync;
    (fs as unknown as { statSync: unknown }).statSync = () => { throw new Error('stat boom'); };
    try {
      assert.equal(dl._getExistingSize(file), 0);
    } finally {
      (fs as unknown as { statSync: unknown }).statSync = originalStat;
    }
  });

  it('cleanup：目录不可读时静默返回', () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT || '/tmp', 'dl-clean-'));
    const dl = new ResilientDownloader({ tempDir: dir, taskInfo: { stop: false } } as never);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.doesNotThrow(() => dl.cleanup());
  });

  it('HEAD 请求失败时假设支持 Range 并继续下载', async () => {
    const server = await serve((req, res) => {
      if (req.method === 'HEAD') { res.writeHead(500); res.end(); return; }
      res.writeHead(200, { 'content-length': BODY.length });
      res.end(BODY);
    });
    try {
      const dl = makeDl();
      const out = path.join(tempDir, 'head-fail.bin');
      await dl.download(server.url + '/file', out);
      assert.deepEqual(fs.readFileSync(out), BODY);
    } finally { await server.close(); }
  });

  it('全部重试失败时触发 failed 并抛出', async () => {
    const server = await serve((req, res) => {
      if (req.method === 'HEAD') { headOk(res); return; }
      res.writeHead(500); res.end('nope');
    });
    try {
      const dl = makeDl({ maxRetries: 1, retryDelay: 5 });
      let failed = false;
      dl.on('failed', () => { failed = true; });
      await assert.rejects(dl.download(server.url + '/file', path.join(tempDir, 'allfail.bin')), /下载失败/);
      assert.equal(failed, true);
    } finally { await server.close(); }
  });

  it('下载流中 taskInfo.stop 置真会取消并不再重试', async () => {
    const taskInfo = { stop: false };
    const server = await serve((req, res) => {
      if (req.method === 'HEAD') { headOk(res); return; }
      res.writeHead(200, { 'content-length': BODY.length });
      res.write(BODY.slice(0, 4));
      taskInfo.stop = true;
      setTimeout(() => { try { res.write(BODY.slice(4)); res.end(); } catch { /* 客户端已断开 */ } }, 30);
    });
    try {
      const dl = new ResilientDownloader({ tempDir, taskInfo, maxRetries: 3, retryDelay: 5 } as never);
      dl.on('error', () => { /* 吃掉 error */ });
      dl.on('failed', () => { /* failed */ });
      await assert.rejects(dl.download(server.url + '/file', path.join(tempDir, 'stop.bin')));
    } finally { await server.close(); }
  });
});
