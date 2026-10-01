/** scannerWorkflow 注入式流程：抓取回退/入库/清理/封面/更新/声优修复，逐分支主进程测试。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  scrapeMetadataWithFallback,
  persistScrapedMetadata,
  cleanupOneWork,
  coverScanOneWork,
  runUpdateMetadata,
  runFixVADatabase,
} from '../../src/filesystem/scannerWorkflow';
import type { ScannerHooks } from '../../src/filesystem/scannerWorkflow';
import type { CleanupCounts, CoverScanCounts } from '../../src/filesystem/scannerLogic';
import type { WorkLocation } from '../../src/filesystem/backend/types';

function recordingHooks() {
  const calls = {
    consoleLog: [] as string[],
    consoleError: [] as string[],
    mainLog: [] as string[],
    mainInfo: [] as string[],
    mainWarn: [] as string[],
    mainError: [] as string[],
    taskAdd: [] as string[],
    taskLog: [] as [string, string][],
    taskInfo: [] as [string, string][],
    taskWarn: [] as [string, string][],
    taskError: [] as [string, string][],
    taskRemove: [] as [string, string][],
    resultAdd: [] as [string, string, number][],
  };
  const hooks: ScannerHooks = {
    consoleLog: (m) => { calls.consoleLog.push(m); },
    consoleError: (m) => { calls.consoleError.push(m); },
    mainLog: (m) => { calls.mainLog.push(m); },
    mainInfo: (m) => { calls.mainInfo.push(m); },
    mainWarn: (m) => { calls.mainWarn.push(m); },
    mainError: (m) => { calls.mainError.push(m); },
    taskAdd: (rjcode) => { calls.taskAdd.push(rjcode); },
    taskLog: (rjcode, m) => { calls.taskLog.push([rjcode, m]); },
    taskInfo: (rjcode, m) => { calls.taskInfo.push([rjcode, m]); },
    taskWarn: (rjcode, m) => { calls.taskWarn.push([rjcode, m]); },
    taskError: (rjcode, m) => { calls.taskError.push([rjcode, m]); },
    taskRemove: (rjcode, result) => { calls.taskRemove.push([rjcode, result]); },
    resultAdd: (rjcode, result, count) => { calls.resultAdd.push([rjcode, result, count]); },
  };
  return { hooks, calls };
}

function fakeLocation(workRelPath = 'RJ123456'): WorkLocation {
  return {
    provider: { exists: async () => false } as unknown as WorkLocation['provider'],
    rootFolderName: 'test',
    workRelPath,
    writable: true,
  };
}

describe('scannerWorkflow scrapeMetadataWithFallback', () => {
  it('DLsite 成功时不走 ASMR', async () => {
    const { hooks, calls } = recordingHooks();
    let asmrCalled = false;
    const data = await scrapeMetadataWithFallback(123456, {
      scrapeDlsite: async () => ({ title: 'ok' }),
      scrapeAsmr: async () => { asmrCalled = true; return { title: 'asmr' }; },
      hooks,
    });
    assert.deepEqual(data, { title: 'ok' });
    assert.equal(asmrCalled, false);
    assert.ok(calls.consoleLog.some((m) => m.includes('从 DLsite 数据源抓取元数据成功')));
  });

  it('DLsite 失败回退 ASMR', async () => {
    const { hooks, calls } = recordingHooks();
    const data = await scrapeMetadataWithFallback(123456, {
      scrapeDlsite: async () => { throw new Error('dlsite boom'); },
      scrapeAsmr: async () => ({ title: 'asmr' }),
      hooks,
    });
    assert.deepEqual(data, { title: 'asmr' });
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('DLSite 获取元数据失败')));
    assert.ok(calls.consoleLog.some((m) => m.includes('从 ASMR ONE 数据源抓取元数据成功')));
  });

  it('两者都失败返回 null 并给出总失败日志', async () => {
    const { hooks, calls } = recordingHooks();
    const data = await scrapeMetadataWithFallback(123456, {
      scrapeDlsite: async () => { throw new Error('dlsite boom'); },
      scrapeAsmr: async () => { throw new Error('asmr boom'); },
      hooks,
    });
    assert.equal(data, null);
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('ASMR ONE获取元数据失败')));
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('所有尝试获取元数据的方法均失败')));
  });
});

describe('scannerWorkflow persistScrapedMetadata', () => {
  it('metadata 为 null → failed', async () => {
    const { hooks, calls } = recordingHooks();
    assert.equal(await persistScrapedMetadata(null, 123456, 'test', 'dir', false, { insertWorkMetadata: async () => {}, hooks }), 'failed');
    assert.ok(calls.taskError.some(([, m]) => m.includes('元数据获取失败')));
  });

  it('补全根目录/路径/字幕状态后入库', async () => {
    const { hooks, calls } = recordingHooks();
    const metadata: Record<string, unknown> = {};
    assert.equal(await persistScrapedMetadata(metadata, 123456, 'lib', 'sub/RJ123456', true, { insertWorkMetadata: async () => {}, hooks }), 'added');
    assert.equal(metadata.rootFolderName, 'lib');
    assert.equal(metadata.dir, 'sub/RJ123456');
    assert.equal(metadata.lyric_status, 'local');
    assert.ok(calls.taskInfo.some(([, m]) => m.includes('元数据成功添加到数据库')));
  });

  it('无字幕时 lyric_status 为空串', async () => {
    const metadata: Record<string, unknown> = {};
    await persistScrapedMetadata(metadata, 123456, 'lib', 'dir', false, { insertWorkMetadata: async () => {} });
    assert.equal(metadata.lyric_status, '');
  });

  it('入库抛错 → failed', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await persistScrapedMetadata({}, 123456, 'lib', 'dir', false, {
      insertWorkMetadata: async () => { throw new Error('insert boom'); },
      hooks,
    });
    assert.equal(result, 'failed');
    assert.ok(calls.taskError.some(([, m]) => m.includes('元数据添加失败')));
  });
});

function cleanupCounts(): CleanupCounts {
  return { removed: 0, kept: 0, failed: 0 };
}

describe('scannerWorkflow cleanupOneWork', () => {
  const work = { id: 123456, root_folder: 'test', dir: 'RJ123456' };

  it('resolveWork 抛错视为不存在 → 移除并删封面', async () => {
    const counts = cleanupCounts();
    const { hooks, calls } = recordingHooks();
    let deleted = '';
    await cleanupOneWork(work, counts, {
      resolveWork: () => { throw new Error('no root'); },
      providerExists: async () => true,
      removeWork: async () => {},
      deleteCover: (rjcode) => { deleted = rjcode; },
      hooks,
    });
    assert.deepEqual(counts, { removed: 1, kept: 0, failed: 0 });
    assert.equal(deleted, 'RJ123456');
    assert.ok(calls.mainLog.some((m) => m.includes('已移除其数据')));
  });

  it('文件夹仍存在 → kept', async () => {
    const counts = cleanupCounts();
    let removeCalled = false;
    await cleanupOneWork(work, counts, {
      resolveWork: () => fakeLocation(),
      providerExists: async () => true,
      removeWork: async () => { removeCalled = true; },
      deleteCover: () => {},
    });
    assert.deepEqual(counts, { removed: 0, kept: 1, failed: 0 });
    assert.equal(removeCalled, false);
  });

  it('文件夹不存在 → 移除并删封面', async () => {
    const counts = cleanupCounts();
    let deleted = '';
    await cleanupOneWork(work, counts, {
      resolveWork: () => fakeLocation(),
      providerExists: async () => false,
      removeWork: async () => {},
      deleteCover: (rjcode) => { deleted = rjcode; },
    });
    assert.deepEqual(counts, { removed: 1, kept: 0, failed: 0 });
    assert.equal(deleted, 'RJ123456');
  });

  it('exists 查询失败 → failed，不删除', async () => {
    const counts = cleanupCounts();
    const { hooks, calls } = recordingHooks();
    let removeCalled = false;
    await cleanupOneWork(work, counts, {
      resolveWork: () => fakeLocation(),
      providerExists: async () => { throw new Error('net boom'); },
      removeWork: async () => { removeCalled = true; },
      deleteCover: () => {},
      hooks,
    });
    assert.deepEqual(counts, { removed: 0, kept: 0, failed: 1 });
    assert.equal(removeCalled, false);
    assert.ok(calls.mainError.some((m) => m.includes('检查作品文件夹时出错')));
  });

  it('removeWork 失败 → failed', async () => {
    const counts = cleanupCounts();
    const { hooks, calls } = recordingHooks();
    await cleanupOneWork(work, counts, {
      resolveWork: () => fakeLocation(),
      providerExists: async () => false,
      removeWork: async () => { throw new Error('db boom'); },
      deleteCover: () => {},
      hooks,
    });
    assert.deepEqual(counts, { removed: 0, kept: 0, failed: 1 });
    assert.ok(calls.mainError.some((m) => m.includes('在清理数据过程中出错')));
  });

  it('删封面失败（非 ENOENT）记录错误，但仍算 removed', async () => {
    const counts = cleanupCounts();
    const { hooks, calls } = recordingHooks();
    await cleanupOneWork(work, counts, {
      resolveWork: () => fakeLocation(),
      providerExists: async () => false,
      removeWork: async () => {},
      deleteCover: () => { const err = new Error('delete boom') as Error & { code?: string }; err.code = 'EPERM'; throw err; },
      hooks,
    });
    assert.deepEqual(counts, { removed: 1, kept: 0, failed: 0 });
    assert.ok(calls.mainError.some((m) => m.includes('在删除封面过程中出错')));
  });

  it('删封面 ENOENT 静默忽略', async () => {
    const counts = cleanupCounts();
    const { hooks, calls } = recordingHooks();
    await cleanupOneWork(work, counts, {
      resolveWork: () => fakeLocation(),
      providerExists: async () => false,
      removeWork: async () => {},
      deleteCover: () => { const err = new Error('missing') as Error & { code?: string }; err.code = 'ENOENT'; throw err; },
      hooks,
    });
    assert.deepEqual(counts, { removed: 1, kept: 0, failed: 0 });
    assert.equal(calls.mainError.length, 0);
  });
});

function coverScanCounts(): CoverScanCounts {
  return { added: 0, skipped: 0, failed: 0 };
}

describe('scannerWorkflow coverScanOneWork', () => {
  it('自定义作品跳过', async () => {
    const counts = coverScanCounts();
    const { hooks, calls } = recordingHooks();
    let downloadCalled = false;
    await coverScanOneWork({ id: 123456, is_custom_meta: 1 }, counts, {
      coverFolderDir: '/covers',
      exists: () => false,
      downloadCover: async () => { downloadCalled = true; return 'added'; },
      hooks,
    });
    assert.deepEqual(counts, { added: 0, skipped: 1, failed: 0 });
    assert.equal(downloadCalled, false);
    assert.ok(calls.mainLog.some((m) => m.includes('自定义作品，跳过封面扫描')));
  });

  it('封面完整跳过', async () => {
    const counts = coverScanCounts();
    let downloadCalled = false;
    await coverScanOneWork({ id: 123456, is_custom_meta: 0 }, counts, {
      coverFolderDir: '/covers',
      exists: () => true,
      downloadCover: async () => { downloadCalled = true; return 'added'; },
    });
    assert.deepEqual(counts, { added: 0, skipped: 1, failed: 0 });
    assert.equal(downloadCalled, false);
  });

  it('缺失封面 → 下载成功计入 added', async () => {
    const counts = coverScanCounts();
    const { hooks, calls } = recordingHooks();
    const requested: string[][] = [];
    await coverScanOneWork({ id: 123456 }, counts, {
      coverFolderDir: '/covers',
      exists: () => false,
      downloadCover: async (_rjcode, types) => { requested.push(types); return 'added'; },
      hooks,
    });
    assert.deepEqual(counts, { added: 1, skipped: 0, failed: 0 });
    assert.deepEqual(requested, [['main', 'sam', '240x240']]);
    assert.deepEqual(calls.taskAdd, ['RJ123456']);
    assert.deepEqual(calls.resultAdd, [['RJ123456', 'added', 1]]);
  });

  it('下载失败计入 failed', async () => {
    const counts = coverScanCounts();
    await coverScanOneWork({ id: 123456 }, counts, {
      coverFolderDir: '/covers',
      exists: (p) => p.endsWith('_sam.jpg'), // 只缺 main/240x240
      downloadCover: async () => 'failed',
    });
    assert.deepEqual(counts, { added: 0, skipped: 0, failed: 1 });
  });
});

describe('scannerWorkflow runUpdateMetadata', () => {
  it('自定义元数据作品跳过更新', async () => {
    const { hooks, calls } = recordingHooks();
    let scrapeCalled = false;
    const result = await runUpdateMetadata(123456, {}, {
      getWork: async () => ({ is_custom_meta: 1 }),
      scrape: async () => { scrapeCalled = true; return {}; },
      updateWorkMetadata: async () => {},
      hooks,
    });
    assert.equal(result, 'failed');
    assert.equal(scrapeCalled, false);
    assert.ok(calls.taskLog.some(([, m]) => m.includes('存在自定义元数据')));
  });

  it('抓取失败（null）→ failed', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await runUpdateMetadata(123456, {}, {
      getWork: async () => ({}),
      scrape: async () => null,
      updateWorkMetadata: async () => {},
      hooks,
    });
    assert.equal(result, 'failed');
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('获取元数据失败，跳过更新')));
  });

  it('抓取成功写入并注入 id', async () => {
    let updated: Record<string, unknown> | undefined;
    const result = await runUpdateMetadata(123456, { includeVA: true }, {
      getWork: async () => ({}),
      scrape: async () => ({ title: 'x' }),
      updateWorkMetadata: async (m) => { updated = m; },
    });
    assert.equal(result, 'updated');
    assert.equal(updated?.id, 123456);
    assert.equal(updated?.title, 'x');
  });

  it('按 options 选择 dynamic / full 抓取模式', async () => {
    const modes: string[] = [];
    const deps = {
      getWork: async () => ({}),
      scrape: async (_id: number, mode: 'dynamic' | 'full') => { modes.push(mode); return {}; },
      updateWorkMetadata: async () => {},
    };
    await runUpdateMetadata(123456, {}, deps);
    await runUpdateMetadata(123456, { includeTags: true }, deps);
    assert.deepEqual(modes, ['dynamic', 'full']);
  });

  it('getWork 抛错 → failed 并记录 taskError', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await runUpdateMetadata(123456, {}, {
      getWork: async () => { throw new Error('db boom'); },
      scrape: async () => ({}),
      updateWorkMetadata: async () => {},
      hooks,
    });
    assert.equal(result, 'failed');
    assert.ok(calls.taskError.some(([, m]) => m.includes('在抓取元数据过程中出错')));
    assert.equal(calls.consoleError.length, 1);
  });

  it('写入元数据抛错 → failed', async () => {
    const result = await runUpdateMetadata(123456, {}, {
      getWork: async () => ({}),
      scrape: async () => ({}),
      updateWorkMetadata: async () => { throw new Error('update boom'); },
    });
    assert.equal(result, 'failed');
  });
});

describe('scannerWorkflow runFixVADatabase', () => {
  it('锁不存在时不执行', async () => {
    let called = false;
    const ok = await runFixVADatabase({ lockPresent: false, fixVA: true, fixVoiceActorBug: async () => { called = true; return { updated: 0 }; }, removeLockFile: () => {} });
    assert.equal(ok, true);
    assert.equal(called, false);
  });

  it('开关为假时不执行', async () => {
    let called = false;
    const ok = await runFixVADatabase({ lockPresent: true, fixVA: false, fixVoiceActorBug: async () => { called = true; return { updated: 0 }; }, removeLockFile: () => {} });
    assert.equal(ok, true);
    assert.equal(called, false);
  });

  it('执行成功移除锁文件', async () => {
    const { hooks, calls } = recordingHooks();
    let removed = false;
    const ok = await runFixVADatabase({ lockPresent: true, fixVA: true, fixVoiceActorBug: async () => ({ updated: 2 }), removeLockFile: () => { removed = true; }, hooks });
    assert.equal(ok, true);
    assert.equal(removed, true);
    assert.ok(calls.mainLog.some((m) => m.includes('完成元数据修复')));
  });

  it('修复失败返回 false', async () => {
    const { hooks, calls } = recordingHooks();
    let removed = false;
    const ok = await runFixVADatabase({ lockPresent: true, fixVA: true, fixVoiceActorBug: async () => { throw new Error('va boom'); }, removeLockFile: () => { removed = true; }, hooks });
    assert.equal(ok, false);
    assert.equal(removed, false);
    assert.ok(calls.mainError.some((m) => m.includes('va boom')));
  });
});
