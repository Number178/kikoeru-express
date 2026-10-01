/** ResilientDownloader 断点续传 / 重试 / 进度（本地 mock server，无外网）。 */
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

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<MockServer> {
  return startMockServer(handler);
}

function rangeServer(supportsRange = true): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  return (req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'accept-ranges': supportsRange ? 'bytes' : 'none', 'content-length': BODY.length });
      res.end();
      return;
    }
    const range = req.headers['range'] as string | undefined;
    if (range && supportsRange) {
      const start = Number(/bytes=(\d+)-/.exec(range)![1]);
      res.writeHead(206, {
        'content-range': `bytes ${start}-${BODY.length - 1}/${BODY.length}`,
        'content-length': BODY.length - start,
      });
      res.end(BODY.slice(start));
    } else {
      res.writeHead(200, { 'content-length': BODY.length });
      res.end(BODY);
    }
  };
}

describe('ResilientDownloader', () => {
  let tempDir: string;
  before(() => {
    tempDir = fs.mkdtempSync(path.join(TEST_ROOT || '/tmp', 'dl-'));
  });

  it('缺少 taskInfo 时构造抛错，否则创建临时目录', () => {
    assert.throws(() => new ResilientDownloader({ tempDir: path.join(tempDir, 'x') } as never), /missiong taskInfo/);
    const dir = path.join(tempDir, 'created');
    const dl = new ResilientDownloader({ tempDir: dir, taskInfo: { stop: false } } as never);
    assert.ok(fs.existsSync(dir));
    assert.equal(dl._getExistingSize(path.join(dir, 'missing.tmp')), 0);
    assert.match(dl._generateTempName('http://a/b'), /^download_[A-Za-z0-9]+_\d+\.tmp$/);
    assert.equal(dl._formatBytes(0), '0 Bytes');
    assert.match(dl._formatBytes(2048), /KB$/);
  });

  it('全新下载并写入最终文件', async () => {
    const server = await serve(rangeServer(true));
    try {
      const dl = new ResilientDownloader({ tempDir, taskInfo: { stop: false } } as never);
      const events: string[] = [];
      dl.on('complete', () => events.push('complete'));
      const out = path.join(tempDir, 'out1.bin');
      await dl.download(server.url + '/file', out);
      assert.deepEqual(fs.readFileSync(out), BODY);
      assert.deepEqual(events, ['complete']);
    } finally {
      await server.close();
    }
  });

  it('服务端支持 Range 时从已有临时文件断点续传', async () => {
    const server = await serve(rangeServer(true));
    try {
      const dl = new ResilientDownloader({ tempDir, taskInfo: { stop: false } } as never);
      const out = path.join(tempDir, 'out2.bin');
      const tempFile = 'resume.tmp';
      fs.writeFileSync(path.join(tempDir, tempFile), BODY.slice(0, 4));
      await dl.download(server.url + '/file', out, tempFile);
      assert.deepEqual(fs.readFileSync(out), BODY);
    } finally {
      await server.close();
    }
  });

  it('服务端不支持 Range 且有残留临时文件时重新下载', async () => {
    const server = await serve(rangeServer(false));
    try {
      const dl = new ResilientDownloader({ tempDir, taskInfo: { stop: false } } as never);
      const out = path.join(tempDir, 'out3.bin');
      const tempFile = 'norest.tmp';
      fs.writeFileSync(path.join(tempDir, tempFile), BODY.slice(0, 4));
      await dl.download(server.url + '/file', out, tempFile);
      assert.deepEqual(fs.readFileSync(out), BODY);
    } finally {
      await server.close();
    }
  });

  it('失败后按 maxRetries 重试并最终成功', async () => {
    let attempts = 0;
    const server = await serve((req, res) => {
      if (req.method === 'HEAD') { res.writeHead(200, { 'accept-ranges': 'bytes' }); res.end(); return; }
      attempts++;
      if (attempts === 1) { res.writeHead(500); res.end('fail'); return; }
      res.writeHead(200, { 'content-length': BODY.length });
      res.end(BODY);
    });
    try {
      const dl = new ResilientDownloader({ tempDir, taskInfo: { stop: false }, maxRetries: 3, retryDelay: 10 } as never);
      const events: string[] = [];
      dl.on('retry', () => events.push('retry'));
      dl.on('error', () => events.push('error'));
      const out = path.join(tempDir, 'out4.bin');
      await dl.download(server.url + '/file', out);
      assert.deepEqual(fs.readFileSync(out), BODY);
      assert.ok(events.includes('retry'), '应触发 retry 事件');
      assert.ok(events.includes('error'), '应触发 error 事件');
    } finally {
      await server.close();
    }
  });

  it('分块慢速响应时上报 progress 事件', async () => {
    const half = Math.floor(BODY.length / 2);
    const server = await serve((req, res) => {
      if (req.method === 'HEAD') { res.writeHead(200, { 'accept-ranges': 'bytes' }); res.end(); return; }
      res.writeHead(200, { 'content-length': BODY.length });
      res.write(BODY.slice(0, half));
      setTimeout(() => { res.write(BODY.slice(half)); res.end(); }, 320);
    });
    try {
      const dl = new ResilientDownloader({ tempDir, taskInfo: { stop: false } } as never);
      let progressed = false;
      dl.on('progress', () => { progressed = true; });
      const out = path.join(tempDir, 'out5.bin');
      await dl.download(server.url + '/file', out);
      assert.deepEqual(fs.readFileSync(out), BODY);
      assert.equal(progressed, true);
    } finally {
      await server.close();
    }
  });

  it('cleanup 删除过期的 .tmp 文件', () => {
    const dl = new ResilientDownloader({ tempDir, taskInfo: { stop: false } } as never);
    const oldFile = path.join(tempDir, 'old.tmp');
    const freshFile = path.join(tempDir, 'fresh.tmp');
    fs.writeFileSync(oldFile, 'x');
    fs.writeFileSync(freshFile, 'y');
    const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
    fs.utimesSync(oldFile, twoDaysAgo / 1000, twoDaysAgo / 1000);
    dl.cleanup();
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(freshFile), true);
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});
