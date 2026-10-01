/** OpenListProvider 未覆盖分支：无 raw_url、非预期响应、分页、UA 直链、并发闸门、网络错误。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'http';
import { startMockServer, sendJson } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { OpenListProvider } from '../../src/filesystem/backend/openlistProvider';
import * as sourceUserAgent from '../../src/filesystem/backend/sourceUserAgent';

/** 支持分页、无签名直链、非法响应体与慢响应的 mock。 */
function branchMock(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = req.url || '';
  const host = req.headers.host || '127.0.0.1';

  if (url.startsWith('/d/')) {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.from('BINARY:' + decodeURIComponent(url.slice(3))));
    return;
  }

  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body: Record<string, unknown>;
    try { body = JSON.parse(raw || '{}') as Record<string, unknown>; } catch { body = {}; }

    if (url === '/api/auth/login') { sendJson(res, { code: 200, message: 'ok', data: { token: 'tok' } }); return; }

    if (url === '/api/fs/get') {
      const p = String(body.path ?? '');
      if (p === '/nourl.pdf') {
        sendJson(res, { code: 200, message: 'ok', data: { name: 'nourl.pdf', is_dir: false } });
        return;
      }
      if (p === '/missing') {
        sendJson(res, { code: 404, message: 'object not found', data: null });
        return;
      }
      if (p === '/malformed') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"foo":1}');
        return;
      }
      const name = p.split('/').pop();
      setTimeout(() => {
        sendJson(res, { code: 200, message: 'ok', data: { name, is_dir: false, size: 3, modified: '2020-01-01T00:00:00Z', raw_url: 'http://' + host + '/d/' + name } });
      }, 20);
      return;
    }

    if (url === '/api/fs/list') {
      const page = Number(body.page ?? 1);
      const content = page === 1
        ? Array.from({ length: 200 }, (_, i) => ({ name: 'f' + i, is_dir: false, size: 1, modified: '2020-01-01T00:00:00Z' }))
        : [{ name: 'last', is_dir: false, size: 1, modified: '2020-01-01T00:00:00Z' }];
      sendJson(res, { code: 200, message: 'ok', data: { content, total: 201 } });
      return;
    }

    sendJson(res, { code: 404, message: 'not found', data: null });
  });
}

describe('OpenListProvider 分支补充', () => {
  let mock: MockServer;
  let provider: OpenListProvider;
  before(async () => {
    mock = await startMockServer(branchMock);
    provider = new OpenListProvider('mock', { name: 'mock', url: mock.url, basePath: '/', username: 'u', password: 'p' });
    await provider.init();
  });
  after(async () => { await provider.dispose(); await mock.close(); });

  it('init basePath 不存在时抛 RootFolderNotFoundError', async () => {
    const p = new OpenListProvider('missing', { name: 'missing', url: mock.url, basePath: '/missing', username: 'u', password: 'p' });
    await assert.rejects(() => p.init(), (e: Error) => e.name === 'RootFolderNotFoundError');
  });

  it('fs/get 无 raw_url 时 resolveSource 抛错', async () => {
    await assert.rejects(() => provider.resolveSource('nourl.pdf'), /未返回直链/);
  });

  it('响应体格式非预期时抛错', async () => {
    await assert.rejects(() => provider.stat('malformed'), /非预期格式/);
  });

  it('fs/list 分页拉全（>=PAGE_SIZE 时翻页）', async () => {
    const entries = await provider.list('');
    assert.equal(entries.length, 201);
  });

  it('readFile 对百度直链补 User-Agent', async () => {
    const original = sourceUserAgent.getSourceUserAgent;
    (sourceUserAgent as unknown as { getSourceUserAgent: unknown }).getSourceUserAgent = (): string => 'pan.baidu.com';
    try {
      const buffer = await provider.readFile('a.mp3');
      assert.equal(buffer.toString(), 'BINARY:a.mp3');
    } finally {
      (sourceUserAgent as unknown as { getSourceUserAgent: unknown }).getSourceUserAgent = original;
    }
  });

  it('并发请求超过闸门时排队执行', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => provider.stat('f' + i + '.mp3')),
    );
    assert.equal(results.length, 12);
    assert.ok(results.every((r) => r && r.isDir === false));
  });

  it('网络错误时 request 抛「请求失败」', async () => {
    const dead = await startMockServer(branchMock);
    const p = new OpenListProvider('dead', { name: 'dead', url: dead.url, basePath: '/', username: 'u', password: 'p' });
    await p.init();
    await dead.close();
    await assert.rejects(() => p.stat('a.mp3'), /OpenList 请求失败/);
  });
});
