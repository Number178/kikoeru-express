/** syncer 下载事件回调分支：patch ResilientDownloader，覆盖 progress/retry/complete/error/最终失败/stop 中断。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { waitFor } from '../helpers/wait';
import * as downloaderModule from '../../src/routes/utils/downloader';

class FakeDownloader extends EventEmitter {
  constructor(public options: { taskInfo?: { stop: boolean } } = {}) { super(); }
  async download(_url: string, outputPath: string): Promise<void> {
    this.emit('progress', { downloaded: 1, total: 4, percentage: 25 });
    this.emit('progress', { downloaded: 1, total: 4 });
    this.emit('retry', { attempt: 2 });
    this.emit('complete', { outputPath });
    this.emit('error', { error: new Error('dl err') });
    if (this.options.taskInfo) this.options.taskInfo.stop = true;
    throw new Error('download failed after retries');
  }
  cleanup(): void { /* noop */ }
}

describe('syncer 下载事件分支', () => {
  let app: TestApp;
  const original = downloaderModule.default;
  // 本用例会故意触发下载失败/stop 的 console.error（含堆栈），过大 stdout 会触发 node:test 的
  // "Unable to deserialize cloned data" 环境 bug；这里静音 console。
  const originalConsole = { log: console.log, warn: console.warn, error: console.error };
  before(async () => {
    app = await startTestApp();
    console.log = () => {};
    console.warn = () => {};
    console.error = () => {};
    (downloaderModule as unknown as { default: unknown }).default = FakeDownloader;
  });
  after(async () => {
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
    (downloaderModule as unknown as { default: unknown }).default = original;
    await app.close();
  });

  it('下载事件回调与 stop 中断均被处理且任务结束', async () => {
    const code = 'RJ7' + String(Date.now()).slice(-6);
    const post = await jsonRequest(app.baseUrl + '/api/syncer', 'POST', {
      host: 'http://127.0.0.1:1',
      code,
      rootFolderName: 'test',
      overwrite: false,
      treeTracks: [
        { title: 'a.bin', type: 'file', mediaDownloadUrl: 'http://127.0.0.1:1/a.bin' },
        { title: 'b.bin', type: 'file', mediaDownloadUrl: 'http://127.0.0.1:1/b.bin' },
      ],
    });
    assert.equal(post.status, 200);
    await waitFor(async () => {
      const list = await getJson(app.baseUrl + '/api/syncer/task');
      const task = (list.body as { info: Array<{ code: string; finished?: boolean }> }).info.find((t) => t.code === code);
      return Boolean(task?.finished);
    }, { timeoutMs: 10000, description: 'syncer 下载事件任务结束' });
  });
});
