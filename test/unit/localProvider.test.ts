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

  it('abs：NFC 路径在 miss 时同步 readdir 还原磁盘原始名（NFD 文件与目录）', () => {
    const nfdRoot = fs.mkdtempSync(path.join(TEST_MEDIA_ROOT || '/tmp', 'lp-nfd-'));
    try {
      // 文件：café 的 NFD 形式 = cafe + U+0301；目录：ぐ 的 NFD 形式 = く + U+3099
      const nfdFile = path.join(nfdRoot, 'cafe\u0301.mp3');
      const nfdDir = path.join(nfdRoot, '\u304f\u3099');
      fs.writeFileSync(nfdFile, 'x');
      fs.mkdirSync(nfdDir);
      fs.writeFileSync(path.join(nfdDir, 'a.txt'), 'y');

      const nfdProvider = new LocalProvider('nfd', nfdRoot, { dirNameCacheMax: 8 });
      // 事先没有任何枚举/index 调用，完全依赖 abs() 的同步重建
      assert.equal(nfdProvider.abs('caf\u00e9.mp3'), nfdFile);
      assert.equal(nfdProvider.abs('\u3050/a.txt'), path.join(nfdDir, 'a.txt'));
      assert.equal(nfdProvider.getLocalPath('caf\u00e9.mp3'), nfdFile);

      // 缓存只保存「需要还原」的条目：NFC-only 的名字不该进 map
      const cache = (nfdProvider as unknown as { dirNameCache: Map<string, Map<string, string>> }).dirNameCache;
      assert.equal(cache.get(nfdRoot)?.get('\u3050'), '\u304f\u3099');
      assert.equal(cache.get(nfdRoot)?.has('a.txt'), false);
    } finally {
      fs.rmSync(nfdRoot, { recursive: true, force: true });
    }
  });

  it('abs：目录映射缓存有上限，淘汰后再次访问会同步重建', () => {
    const cacheRoot = fs.mkdtempSync(path.join(TEST_MEDIA_ROOT || '/tmp', 'lp-lru-'));
    try {
      const dirs: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const dir = path.join(cacheRoot, `dir${i}`);
        fs.mkdirSync(dir);
        // 每层都放一个 NFD 文件名，确保必须查目录映射
        fs.writeFileSync(path.join(dir, 'cafe\u0301.mp3'), 'x');
        dirs.push(dir);
      }
      const tiny = new LocalProvider('tiny', cacheRoot, { dirNameCacheMax: 1 });
      for (let i = 0; i < dirs.length; i += 1) {
        assert.equal(tiny.abs(`dir${i}/caf\u00e9.mp3`), path.join(dirs[i], 'cafe\u0301.mp3'));
        const cache = (tiny as unknown as { dirNameCache: Map<string, unknown> }).dirNameCache;
        assert.ok(cache.size <= 1, '缓存不能超过配置的目录数上限');
      }
      // 第一项早已被淘汰，重新访问仍应能还原
      assert.equal(tiny.abs('dir0/caf\u00e9.mp3'), path.join(dirs[0], 'cafe\u0301.mp3'));
    } finally {
      fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it('abs：rename 后父目录映射失效，不会把旧 NFD 名字还原到已不存在的路径', async () => {
    const renameRoot = fs.mkdtempSync(path.join(TEST_MEDIA_ROOT || '/tmp', 'lp-rename-'));
    try {
      const nfdFile = path.join(renameRoot, 'cafe\u0301.mp3');
      fs.writeFileSync(nfdFile, 'x');
      const renameProvider = new LocalProvider('rename', renameRoot);
      assert.equal(renameProvider.abs('caf\u00e9.mp3'), nfdFile);

      await renameProvider.rename('caf\u00e9.mp3', 'plain.mp3');
      assert.equal(renameProvider.abs('caf\u00e9.mp3'), path.join(renameRoot, 'caf\u00e9.mp3'));
      assert.equal(await renameProvider.exists('caf\u00e9.mp3'), false);
      assert.equal(renameProvider.abs('plain.mp3'), path.join(renameRoot, 'plain.mp3'));
    } finally {
      fs.rmSync(renameRoot, { recursive: true, force: true });
    }
  });

  it('abs：目录里新增 NFD 文件后，listRecursive 会让旧映射失效并重新发现', async () => {
    const growRoot = fs.mkdtempSync(path.join(TEST_MEDIA_ROOT || '/tmp', 'lp-grow-'));
    try {
      const dir = path.join(growRoot, 'work');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'a.txt'), 'a');

      const growProvider = new LocalProvider('grow', growRoot);
      // 先访问一次，把 work 目录缓存成「没有 NFD 名字」的空映射
      assert.equal(await growProvider.exists('work/a.txt'), true);

      // 外部新增一个 NFD 文件：缓存里还不知道它的原始名
      const nfdFile = path.join(dir, 'cafe\u0301.mp3');
      fs.writeFileSync(nfdFile, 'x');

      // 重新枚举会让 work 子树的映射失效，随后 abs 用 readdirSync 找到新名字
      const files: string[] = [];
      for await (const entry of growProvider.listRecursive('work')) files.push(entry.relPath);
      assert.deepEqual(files.sort(), ['work/a.txt', 'work/caf\u00e9.mp3']);
      assert.equal(growProvider.abs('work/caf\u00e9.mp3'), nfdFile);
    } finally {
      fs.rmSync(growRoot, { recursive: true, force: true });
    }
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
