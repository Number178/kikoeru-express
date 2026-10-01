import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { openlistMock } from '../helpers/openlistMock';
import { OpenListProvider } from '../../src/filesystem/backend/openlistProvider';
import { config } from '../../src/config';

describe('OpenListProvider', () => {
  let mock: MockServer;
  let provider: OpenListProvider;
  before(async () => {
    mock = await startMockServer(openlistMock);
    provider = new OpenListProvider('mock', { name: 'mock', url: mock.url, basePath: '/', username: 'u', password: 'p' });
    await provider.init();
  });
  after(async () => { await provider.dispose(); await mock.close(); });

  it('基础属性与本地路径', () => {
    assert.equal(provider.writable, false);
    assert.equal(provider.kind, 'openlist');
    assert.equal(provider.getLocalPath('/x'), null);
  });

  it('stat / exists / list（目录优先排序）', async () => {
    const stat = await provider.stat('folder-a');
    assert.equal(stat?.isDir, true);
    assert.equal(await provider.exists('folder-a'), true);
    assert.equal(await provider.exists('missing'), false, '不存在的路径返回 false');

    const entries = await provider.list('');
    assert.deepEqual(entries.map((e) => e.name), ['folder-a', 'file-a.mp3']);
    assert.equal(entries[1].size, 123);
  });

  it('resolveSource / resolveMedia 走签名直链，并区分同源/外部直链', async () => {
    const url = await provider.resolveSource('file-a.mp3');
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/d\/file-a\.mp3$/);
    const target = await provider.resolveMedia('file-a.mp3', 'stream');
    assert.deepEqual(target, { type: 'redirect', url });

    // 外部 host 直链（缓存更短）与非法 URL（退回保守缓存）
    assert.equal(await provider.resolveSource('external.mp3'), 'http://mock/d/external.mp3');
    assert.equal(await provider.resolveSource('weird.mp3'), 'not-a-url');
  });

  it('listRecursive 递归列出文件，并支持 excludeFolderGlobs', async () => {
    const all = [];
    for await (const entry of provider.listRecursive('')) all.push(entry.relPath);
    assert.deepEqual(
      [...all].sort(),
      ['file-a.mp3', 'folder-a/nested.mp3', 'folder-a/skip.tmp'].sort(),
    );

    const prev = config.excludeFolderGlobs;
    config.excludeFolderGlobs = ['**/*.tmp'];
    try {
      const filtered = [];
      for await (const entry of provider.listRecursive('')) filtered.push(entry.relPath);
      assert.deepEqual([...filtered].sort(), ['file-a.mp3', 'folder-a/nested.mp3'].sort());
    } finally {
      config.excludeFolderGlobs = prev;
    }
  });

  it('readFile 通过签名直链拉取内容', async () => {
    const buffer = await provider.readFile('file-a.mp3');
    assert.equal(buffer.toString(), 'BINARY:file-a.mp3');
  });

  it('rename 发送改名请求；非法目标名抛错', async () => {
    await provider.rename('folder-a', 'folder-b');
    await assert.rejects(() => provider.rename('folder-a', ''), /非法的目标名称/);
  });

  it('request 遇 401 会重登并重放一次', async () => {
    const stat = await provider.stat('relogin');
    assert.equal(stat?.isDir, true);
  });

  it('request 对非 200/401 且非「不存在」的错误抛错', async () => {
    await assert.rejects(() => provider.stat('boom'), /OpenList 接口错误/);
  });

  it('登录失败 / 网络错误时 init 抛错', async () => {
    const bad = new OpenListProvider('bad', { name: 'bad', url: mock.url, basePath: '/', username: 'bad', password: 'p' });
    await assert.rejects(() => bad.init());

    const dead = new OpenListProvider('dead', { name: 'dead', url: 'http://127.0.0.1:1', basePath: '/', username: 'u', password: 'p' });
    await assert.rejects(() => dead.init());
  });
});
