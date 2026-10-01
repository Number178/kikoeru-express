/**
 * scannerModules 编排函数的主进程测试。
 *
 * 这些函数原本只在 fork 子进程里跑，覆盖率拿不到；通过对依赖（provider 列表 /
 * processFolder / query / processor）做注入，可以在主进程直接调用并断言其控制流。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  tryProcessFolderListParallel,
  tryScanRootFolders,
  refreshWorks,
  onScanMessage,
} from '../../src/filesystem/scannerModules';
import type { FileSystemProvider, FsEntry } from '../../src/filesystem/backend/types';
import type { ScanFolder } from '../../src/filesystem/utils';
import type { Knex } from 'knex';

function scanFolder(code: string, relativePath: string, rootFolderName = 'test'): ScanFolder {
  return {
    provider: {} as unknown as FileSystemProvider,
    relativePath,
    rootFolderName,
    code,
  };
}

function fakeProvider(name: string, entries: FsEntry[]): FileSystemProvider {
  return {
    kind: 'local',
    name,
    writable: true,
    init: async () => {},
    dispose: async () => {},
    stat: async () => null,
    exists: async () => false,
    list: async (relPath: string) => (relPath === '' ? entries : []),
    listRecursive: async function* (): AsyncGenerator<FsEntry> { /* 无文件 */ },
    readFile: async () => Buffer.alloc(0),
    resolveMedia: async () => ({ type: 'local', path: '/x' }),
    resolveSource: async () => '/x',
    rename: async () => {},
    getLocalPath: (): string | null => null,
  };
}

function workEntry(name: string): FsEntry {
  return { name, relPath: name, isDir: true, size: 0, mtimeMs: 0 };
}

/** 临时把 process.exit 变成抛异常，用于测试 process.exit 分支并避免真的退出测试进程 */
async function runWithExitStub(fn: () => Promise<unknown>): Promise<number | undefined> {
  const original = process.exit;
  let code: number | undefined;
  (process as unknown as { exit: (c?: number) => void }).exit = (c?: number) => {
    code = c;
    throw new Error('__test_exit__');
  };
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__test_exit__') throw err;
  } finally {
    process.exit = original;
  }
  return code;
}

describe('scannerModules tryScanRootFolders', () => {
  it('按勾选范围只扫描对应媒体库，落地为 ScanFolder', async () => {
    const a = fakeProvider('a', [workEntry('RJ123456')]);
    const b = fakeProvider('b', [workEntry('RJ654321')]);
    const folders = await tryScanRootFolders(['a'], [a, b]);
    assert.deepEqual(folders.map((f) => f.code), ['RJ123456']);
    assert.equal(folders[0].rootFolderName, 'a');
    assert.equal(folders[0].relativePath, 'RJ123456');
  });

  it('勾选为空 = 全部媒体库', async () => {
    const a = fakeProvider('a', [workEntry('RJ123456')]);
    const b = fakeProvider('b', [workEntry('RJ654321')]);
    const folders = await tryScanRootFolders([], [a, b]);
    assert.deepEqual(folders.map((f) => f.code).sort(), ['RJ123456', 'RJ654321']);
  });

  it('勾选的媒体库未就绪时跳过（返回空）', async () => {
    const a = fakeProvider('a', [workEntry('RJ123456')]);
    const folders = await tryScanRootFolders(['missing'], [a]);
    assert.deepEqual(folders, []);
  });

  it('递归扫描非作品文件夹（provider 返回空即停止）', async () => {
    const a = fakeProvider('a', [workEntry('sub')]);
    const folders = await tryScanRootFolders(['a'], [a]);
    assert.deepEqual(folders, []);
  });

  it('扫描出错时 process.exit(1)', async () => {
    const boom = fakeProvider('a', []);
    boom.list = async () => { throw new Error('list boom'); };
    const code = await runWithExitStub(() => tryScanRootFolders(['a'], [boom]));
    assert.equal(code, 1);
  });
});

describe('scannerModules tryProcessFolderListParallel', () => {
  it('去重后并发处理，统计各结果；重复项计入 skipped', async () => {
    const dup1 = scanFolder('RJ000001', 'a/RJ000001');
    const dup2 = scanFolder('RJ000001', 'b/RJ000001');
    const rj2 = scanFolder('RJ000002', 'c/RJ000002');
    const cc = scanFolder('CC12345678', 'd/CC12345678');

    const seenCodes: string[] = [];
    const counts = await tryProcessFolderListParallel([dup1, dup2, rj2, cc], async (folder) => {
      seenCodes.push(folder.code);
      if (folder.code === 'RJ000001') return 'added';
      if (folder.code === 'RJ000002') return 'skipped';
      return 'failed';
    });

    // 只处理去重后保留的 dup2 + rj2 + 自定义作品
    assert.deepEqual(seenCodes.sort(), ['CC12345678', 'RJ000001', 'RJ000002']);
    assert.deepEqual(counts, { added: 1, failed: 1, skipped: 2, updated: 0 });
  });

  it('空列表全 0', async () => {
    const counts = await tryProcessFolderListParallel([], async () => 'added');
    assert.deepEqual(counts, { added: 0, failed: 0, skipped: 0, updated: 0 });
  });

  it('处理过程中抛错时 process.exit(1)', async () => {
    const code = await runWithExitStub(() =>
      tryProcessFolderListParallel([scanFolder('RJ000001', 'RJ000001')], async () => {
        throw new Error('process boom');
      }),
    );
    assert.equal(code, 1);
  });
});

describe('scannerModules onScanMessage', () => {
  it('SCAN_INIT_STATE 且无 send 时不报错', () => {
    const originalSend = process.send;
    (process as unknown as { send?: unknown }).send = undefined;
    try {
      onScanMessage({ emit: 'SCAN_INIT_STATE' });
    } finally {
      process.send = originalSend;
    }
  });

  it('SCAN_INIT_STATE 回发当前状态', () => {
    const sent: Array<{ event?: string }> = [];
    const originalSend = process.send;
    (process as unknown as { send: (m: unknown) => boolean }).send = (m) => {
      sent.push(m as { event?: string });
      return true;
    };
    try {
      onScanMessage({ emit: 'SCAN_INIT_STATE' });
    } finally {
      process.send = originalSend;
    }
    assert.ok(sent.some((m) => m.event === 'SCAN_INIT_STATE'));
  });

  it('exit 消息触发 process.exit(1)', async () => {
    const code = await runWithExitStub(async () => {
      onScanMessage({ emit: 'x', exit: true });
    });
    assert.equal(code, 1);
  });
});

describe('scannerModules refreshWorks', () => {
  it('按 processor 结果汇总 updated / failed', async () => {
    const rows = [{ id: 123456 }, { id: 234567 }];
    const fakeQuery = {
      then: (resolve: (value: unknown) => void) => resolve(rows),
    } as unknown as Knex.QueryBuilder;
    const counts = await refreshWorks(fakeQuery, 'id', async (id) => (id === 123456 ? 'updated' : 'failed'));
    assert.deepEqual(counts, { updated: 1, failed: 1 });
  });

  it('空结果返回全 0', async () => {
    const fakeQuery = {
      then: (resolve: (value: unknown) => void) => resolve([]),
    } as unknown as Knex.QueryBuilder;
    const counts = await refreshWorks(fakeQuery, 'id', async () => 'updated');
    assert.deepEqual(counts, { updated: 0, failed: 0 });
  });

  it('支持自定义 id 列名', async () => {
    const rows = [{ work_id: 111111 }, { work_id: 222222 }];
    const fakeQuery = {
      then: (resolve: (value: unknown) => void) => resolve(rows),
    } as unknown as Knex.QueryBuilder;
    const counts = await refreshWorks(fakeQuery, 'work_id', async () => 'updated');
    assert.deepEqual(counts, { updated: 2, failed: 0 });
  });
});

