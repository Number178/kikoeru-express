/** provider registry 的错误/边界分支（本地，无网络）。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../../src/config';
import type { RootFolder } from '../../src/config';
import {
  initProviders,
  listProviders,
  tryGetProvider,
  getProvider,
  requireLocalRoot,
} from '../../src/filesystem/backend/registry';

describe('provider registry 分支', () => {
  let original: RootFolder[];
  before(() => { original = config.rootFolders; });
  after(async () => {
    config.rootFolders = original;
    await initProviders();
  });

  it('local 缺 path / openlist 缺 url / 未知 type 都被跳过', async () => {
    config.rootFolders = [
      { name: 'no-path', type: 'local' },
      { name: 'no-url', type: 'openlist', basePath: '/' },
      { name: 'weird', type: 'ftp' },
    ] as unknown as RootFolder[];
    await initProviders();
    assert.equal(listProviders().length, 0);
    assert.equal(tryGetProvider('no-path'), null);
    assert.equal(tryGetProvider('no-url'), null);
    assert.equal(tryGetProvider('weird'), null);
  });

  it('provider.init 失败记录原因，getProvider 时报出真实原因', async () => {
    config.rootFolders = [
      { name: 'bad-ol', type: 'openlist', url: 'http://127.0.0.1:1', basePath: '/', username: 'u', password: 'p' },
    ] as unknown as RootFolder[];
    await initProviders();
    assert.equal(tryGetProvider('bad-ol'), null);
    assert.throws(() => getProvider('bad-ol'), /初始化失败/);
  });

  it('未配置的媒体库 getProvider 抛错', () => {
    assert.throws(() => getProvider('missing-lib'));
  });

  it('requireLocalRoot：只读 / 无本地路径都抛 UnsupportedOnRemoteError', () => {
    assert.throws(() => requireLocalRoot({ writable: false, rootFolderName: 'ol' } as never, 'save-lrc'), /Unsupported|远程|只读/i);
    assert.throws(
      () => requireLocalRoot({ writable: true, rootFolderName: 'x', workRelPath: '', provider: { getLocalPath: (): string | null => null } } as never, 'save-lrc'),
      /Unsupported|远程|只读/i,
    );
  });
});
