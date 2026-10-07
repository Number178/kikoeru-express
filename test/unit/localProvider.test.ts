/** LocalProvider 单测：目录校验、路径还原、单层/递归枚举、排除规则与读写接口。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
import { LocalProvider, toPosixPath, normalizeName } from '../../src/filesystem/backend/localProvider';
import { RootFolderNotFoundError } from '../../src/filesystem/backend/errors';
import { trySymlink } from '../helpers/symlink';
import { config } from '../../src/config';

describe('LocalProvider', () => {
  let root: string;
  let provider: LocalProvider;
  let brokenLinkCreated = false;
  const originalGlobs = config.excludeFolderGlobs;

  before(() => {
    root = fs.mkdtempSync(path.join(TEST_MEDIA_ROOT || '/tmp', 'lp-'));
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'world');
    fs.writeFileSync(path.join(root, 'sub', 'skip.tmp'), 'x');
    // 断链符号链接在无权限的 Windows 上创建不了（EPERM），此时跳过相关断言
    brokenLinkCreated = trySymlink(path.join(root, 'missing'), path.join(root, 'broken'));
    provider = new LocalProvider('test', root);
  });
  after(() => {
    config.excludeFolderGlobs = originalGlobs;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('init：目录存在通过；不存在或为文件抛 RootFolderNotFoundError', async () => {
    await provider.init();
    await assert.rejects(new LocalProvider('bad', path.join(root, 'nope')).init(), (e: Error) => e instanceof RootFolderNotFoundError);
    await assert.rejects(new LocalProvider('file', path.join(root, 'a.txt')).init(), (e: Error) => e instanceof RootFolderNotFoundError);
  });

  it('dispose：本地库无副作用', async () => {
    await provider.dispose();
  });

  it('abs/stat/exists：空路径回根目录，ENOENT 回 null，ENOTDIR 抛出', async () => {
    assert.equal(provider.abs(''), root);
    assert.equal(provider.abs('sub/b.txt'), path.join(root, 'sub', 'b.txt'));

    const st = await provider.stat('a.txt');
    assert.ok(st);
    assert.equal(st!.isDir, false);
    assert.equal(st!.size, 5);
    assert.ok(st!.mtimeMs > 0);

    assert.equal(await provider.exists('a.txt'), true);
    assert.equal(await provider.exists('nope.txt'), false);
    await assert.rejects(provider.stat('a.txt/x'), (e: Error) => (e as { code?: string }).code === 'ENOTDIR');
  });

  it('abs：NFC 归一化路径能还原磁盘原始名（NFD）', () => {
    const nfdAbs = path.join(root, 'cafe\u0301.mp3');
    (provider as unknown as { indexRawPath: (p: string) => void }).indexRawPath(nfdAbs);
    assert.equal(provider.abs('caf\u00e9.mp3'), nfdAbs);
  });

  it('list：单层枚举、relPath 拼接、跳过断链符号链接', async () => {
    const top = await provider.list('');
    const names = top.map((e) => e.name).sort();
    assert.deepEqual(names, ['a.txt', 'sub']);
    if (brokenLinkCreated) assert.ok(!names.includes('broken'), '断链符号链接应跳过');
    const sub = top.find((e) => e.name === 'sub')!;
    assert.equal(sub.isDir, true);
    assert.equal(sub.relPath, 'sub');
    assert.equal((await provider.list('sub')).map((e) => e.relPath).sort().join(','), 'sub/b.txt,sub/skip.tmp');
    if (brokenLinkCreated) fs.unlinkSync(path.join(root, 'broken'));
  });

  it('listRecursive：按相对路径排除，回收文件条目', async () => {
    config.excludeFolderGlobs = ['**/*.tmp'];
    const files: string[] = [];
    for await (const f of provider.listRecursive()) files.push(f.relPath);
    files.sort();
    assert.deepEqual(files, ['a.txt', 'sub/b.txt']);
    assert.equal(files.every((f) => !f.startsWith('/')), true);

    // 递归枚举子目录
    const subFiles: string[] = [];
    for await (const f of provider.listRecursive('sub')) subFiles.push(f.relPath);
    assert.deepEqual(subFiles, ['sub/b.txt']);
  });

  it('isExcluded：无规则 false；相对与绝对路径都能命中', () => {
    config.excludeFolderGlobs = [];
    assert.equal(provider.isExcluded('sub/skip.tmp'), false);

    config.excludeFolderGlobs = ['**/*.tmp'];
    assert.equal(provider.isExcluded('sub/skip.tmp'), true);
    assert.equal(provider.isExcluded('sub/b.txt'), false);

    config.excludeFolderGlobs = [path.join(root, 'sub', '*')];
    assert.equal(provider.isExcluded('sub/b.txt'), true);
  });

  it('readFile/resolveMedia/resolveSource/getLocalPath', async () => {
    assert.equal((await provider.readFile('a.txt')).toString(), 'hello');
    assert.deepEqual(await provider.resolveMedia('sub/b.txt', 'stream'), { type: 'local', path: path.join(root, 'sub', 'b.txt') });
    assert.equal(await provider.resolveSource('sub/b.txt'), path.join(root, 'sub', 'b.txt'));
    assert.equal(provider.getLocalPath('a.txt'), path.join(root, 'a.txt'));
  });

  it('rename：移动文件', async () => {
    fs.writeFileSync(path.join(root, 'r.txt'), 'r');
    await provider.rename('r.txt', 'r2.txt');
    assert.equal(fs.existsSync(path.join(root, 'r.txt')), false);
    assert.equal(fs.readFileSync(path.join(root, 'r2.txt'), 'utf8'), 'r');
  });

  it('rename：源与目标相同是空操作（Windows 上 rename(a,a) 会因占用报 EPERM）', async () => {
    fs.writeFileSync(path.join(root, 'same.txt'), 's');
    let called = false;
    const originalRename = fs.promises.rename;
    (fs.promises as unknown as { rename: unknown }).rename = async () => { called = true; };
    try {
      await provider.rename('same.txt', 'same.txt');
    } finally {
      (fs.promises as unknown as { rename: unknown }).rename = originalRename;
    }
    assert.equal(called, false, '同路径不应调用底层 rename');
    assert.equal(fs.readFileSync(path.join(root, 'same.txt'), 'utf8'), 's');
  });

  it('rename：被占用（EPERM）时重试，恢复后成功', async () => {
    fs.writeFileSync(path.join(root, 'busy.txt'), 'b');
    const originalRename = fs.promises.rename;
    let attempts = 0;
    (fs.promises as unknown as { rename: unknown }).rename = async (from: unknown, to: unknown) => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('busy') as Error & { code?: string };
        err.code = 'EPERM';
        throw err;
      }
      return originalRename.call(fs.promises, from, to);
    };
    try {
      await provider.rename('busy.txt', 'busy2.txt');
    } finally {
      (fs.promises as unknown as { rename: unknown }).rename = originalRename;
    }
    assert.equal(attempts, 3);
    assert.equal(fs.readFileSync(path.join(root, 'busy2.txt'), 'utf8'), 'b');
  });

  it('list：EPERM 项跳过（System Volume Information 不告警），其他错误抛出', async () => {
    const dir = path.join(root, 'eperm');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'volatile'), 'x');
    fs.writeFileSync(path.join(dir, 'System Volume Information'), 'x');

    const originalStat = fs.promises.stat;
    const looseStat = originalStat as unknown as (...a: unknown[]) => Promise<unknown>;
    const isSpecial = (p: unknown): boolean => {
      const s = String(p);
      return s.endsWith('volatile') || s.endsWith('System Volume Information');
    };
    const throwEperm = (p: unknown): never => {
      const err = new Error('eperm') as Error & { code?: string; path?: unknown };
      err.code = 'EPERM';
      err.path = p;
      throw err;
    };

    try {
      (fs.promises as unknown as { stat: unknown }).stat = async (p: unknown, ...rest: unknown[]) => {
        if (isSpecial(p)) throwEperm(p);
        return looseStat.call(fs.promises, p, ...rest);
      };
      const entries = await provider.list('eperm');
      assert.deepEqual(entries.map((e) => e.name), ['ok.txt']);

      (fs.promises as unknown as { stat: unknown }).stat = async (p: unknown, ...rest: unknown[]) => {
        if (String(p).endsWith('ok.txt')) throw new Error('unexpected stat failure');
        if (isSpecial(p)) throwEperm(p);
        return looseStat.call(fs.promises, p, ...rest);
      };
      await assert.rejects(provider.list('eperm'), /unexpected stat failure/);
    } finally {
      (fs.promises as unknown as { stat: unknown }).stat = originalStat;
    }
  });

  it('toPosixPath/normalizeName', () => {
    assert.equal(toPosixPath(['a', 'b'].join(path.sep)), 'a/b');
    assert.equal(normalizeName('e\u0301'), '\u00e9');
  });
});
