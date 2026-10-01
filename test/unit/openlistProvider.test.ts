import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { openlistMock } from '../helpers/openlistMock';
import { OpenListProvider } from '../../src/filesystem/backend/openlistProvider';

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

    const entries = await provider.list('');
    assert.deepEqual(entries.map((e) => e.name), ['folder-a', 'file-a.mp3']);
    assert.equal(entries[1].size, 123);
  });

  it('resolveSource / resolveMedia 走签名直链', async () => {
    const url = await provider.resolveSource('file-a.mp3');
    assert.equal(url, 'http://mock/d/root');
    const target = await provider.resolveMedia('file-a.mp3', 'stream');
    assert.deepEqual(target, { type: 'redirect', url: 'http://mock/d/root' });
  });
});
