/** scannerWorkflow 注入式流程：抓取回退/入库/清理/封面/更新/声优修复，逐分支主进程测试。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  scrapeMetadataWithFallback,
  persistScrapedMetadata,
  processFolderCore,
  cleanupOneWork,
  coverScanOneWork,
  runUpdateMetadata,
  runFixVADatabase,
  ensureCoverFolder,
  runScanPhases,
  handleScanMessage,
  insertCustomMetadataCore,
  getCoverImageCore,
  fetchCoverForWorkCore,
  makeUpdateScrapeFn,
} from '../../src/filesystem/scannerWorkflow';
import type { CoverImageDeps, ProcessFolderDeps, ScanPhasesDeps, ScannerHooks } from '../../src/filesystem/scannerWorkflow';
import type { CleanupCounts, CoverScanCounts } from '../../src/filesystem/scannerLogic';
import type { WorkLocation } from '../../src/filesystem/backend/types';
import type { ScanFolder } from '../../src/filesystem/utils';

function recordingHooks() {
  const calls = {
    consoleLog: [] as string[],
    consoleError: [] as string[],
    mainLog: [] as string[],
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

describe('scannerWorkflow processFolderCore', () => {
  const loc = fakeLocation('dir');

  function scanFolder(code: string): ScanFolder {
    return {
      provider: {} as unknown as ScanFolder['provider'],
      relativePath: code,
      rootFolderName: 'test',
      code,
    };
  }

  function baseDeps(overrides: Partial<ProcessFolderDeps> = {}): ProcessFolderDeps {
    return {
      countWork: async () => 0,
      isCustomCode: () => false,
      hasLyric: async () => false,
      insertCustomMetadata: async () => null,
      getMetadata: async () => 'added',
      requestWorkScan: () => {},
      getCoverImageForTranslated: async () => 'added',
      ...overrides,
    };
  }

  it('新增自定义作品：code 回写并触发后台扫描', async () => {
    const folder = scanFolder('CC12345678');
    let scanned: [number, string] | null = null;
    const result = await processFolderCore(folder, loc, baseDeps({
      countWork: async () => 0,
      isCustomCode: () => true,
      hasLyric: async () => true,
      insertCustomMetadata: async () => ({ id: 999, code: 'RJ000999' }),
      requestWorkScan: (id, mode) => { scanned = [id, mode]; },
    }));
    assert.equal(result, 'added');
    assert.equal(folder.code, 'RJ000999');
    assert.deepEqual(scanned, [999, 'import']);
  });

  it('已有自定义作品 → skipped，不再插入', async () => {
    let inserted = false;
    const result = await processFolderCore(scanFolder('CC12345678'), loc, baseDeps({
      countWork: async () => 1,
      isCustomCode: () => true,
      insertCustomMetadata: async () => { inserted = true; return null; },
    }));
    assert.equal(result, 'skipped');
    assert.equal(inserted, false);
  });

  it('自定义作品插入失败 → failed', async () => {
    const result = await processFolderCore(scanFolder('CC12345678'), loc, baseDeps({
      countWork: async () => 0,
      isCustomCode: () => true,
      insertCustomMetadata: async () => null,
    }));
    assert.equal(result, 'failed');
  });

  it('已入库的非自定义作品 → skipped，不抓元数据', async () => {
    let fetched = false;
    const result = await processFolderCore(scanFolder('RJ123456'), loc, baseDeps({
      countWork: async () => 1,
      getMetadata: async () => { fetched = true; return 'added'; },
    }));
    assert.equal(result, 'skipped');
    assert.equal(fetched, false);
  });

  it('新作品元数据失败 → failed，不抓封面', async () => {
    let cover = false;
    const result = await processFolderCore(scanFolder('RJ123456'), loc, baseDeps({
      countWork: async () => 0,
      getMetadata: async () => 'failed',
      getCoverImageForTranslated: async () => { cover = true; return 'added'; },
    }));
    assert.equal(result, 'failed');
    assert.equal(cover, false);
  });

  it('新作品元数据成功 + 封面 added → added', async () => {
    const scanned: number[] = [];
    const result = await processFolderCore(scanFolder('RJ123456'), loc, baseDeps({
      countWork: async () => 0,
      getMetadata: async () => 'added',
      getCoverImageForTranslated: async () => 'added',
      requestWorkScan: (id) => { scanned.push(id); },
    }));
    assert.equal(result, 'added');
    assert.equal(scanned.length, 1);
  });

  it('新作品无封面（skipped）也算 added', async () => {
    const result = await processFolderCore(scanFolder('RJ123456'), loc, baseDeps({
      countWork: async () => 0,
      getMetadata: async () => 'added',
      getCoverImageForTranslated: async () => 'skipped',
    }));
    assert.equal(result, 'added');
  });

  it('新作品封面 failed → failed', async () => {
    const result = await processFolderCore(scanFolder('RJ123456'), loc, baseDeps({
      countWork: async () => 0,
      getMetadata: async () => 'added',
      getCoverImageForTranslated: async () => 'failed',
    }));
    assert.equal(result, 'failed');
  });

  it('把新文件夹与字幕状态写进 hooks 日志', async () => {
    const { hooks, calls } = recordingHooks();
    await processFolderCore(scanFolder('RJ123456'), loc, baseDeps({
      countWork: async () => 0,
      hasLyric: async () => true,
      getMetadata: async () => 'added',
      getCoverImageForTranslated: async () => 'added',
      hooks,
    }));
    assert.ok(calls.taskAdd.includes('RJ123456'));
    assert.ok(calls.taskInfo.some(([, m]) => m.includes('发现新文件夹')));
    assert.ok(calls.taskInfo.some(([, m]) => m.includes('作品中是否有字幕：true')));
  });
});

describe('scannerWorkflow ensureCoverFolder', () => {
  it('目录已存在时不创建', () => {
    let mkdir = false;
    assert.equal(ensureCoverFolder({ coverFolderDir: '/covers', exists: () => true, mkdir: () => { mkdir = true; } }), true);
    assert.equal(mkdir, false);
  });

  it('目录不存在则创建', () => {
    let created = '';
    assert.equal(ensureCoverFolder({ coverFolderDir: '/covers', exists: () => false, mkdir: (dir) => { created = dir; } }), true);
    assert.equal(created, '/covers');
  });

  it('创建失败返回 false 并记录错误', () => {
    const { hooks, calls } = recordingHooks();
    assert.equal(ensureCoverFolder({ coverFolderDir: '/covers', exists: () => false, mkdir: () => { throw new Error('mkdir boom'); }, hooks }), false);
    assert.ok(calls.mainError.some((m) => m.includes('文件夹时出错')));
  });
});

describe('scannerWorkflow runScanPhases', () => {
  function scanDeps(overrides: Partial<ScanPhasesDeps> = {}): { deps: ScanPhasesDeps; calls: string[] } {
    const calls: string[] = [];
    const deps: ScanPhasesDeps = {
      ensureCoverFolder: () => { calls.push('ensure'); return true; },
      fixVADatabase: async () => { calls.push('fixVA'); return true; },
      describeScope: () => '全部媒体库',
      listFolders: async () => { calls.push('list'); return []; },
      processFolders: async () => { calls.push('process'); return { added: 1, failed: 2, skipped: 3, updated: 0 }; },
      onInfo: (m) => { calls.push(`info:${m}`); },
      finish: (m) => { calls.push(`finish:${m}`); },
      waitIpcFlush: async () => { calls.push('flush'); },
      waitQueueIdle: async () => { calls.push('idle'); },
      destroyDb: () => { calls.push('destroy'); },
      exit: (code) => { calls.push(`exit:${code}`); },
      ...overrides,
    };
    return { deps, calls };
  }

  it('按顺序执行各阶段并以 0 退出', async () => {
    const { deps, calls } = scanDeps();
    await runScanPhases(deps);
    assert.deepEqual(calls, [
      'ensure',
      'fixVA',
      'info:本次扫描范围：全部媒体库',
      'list',
      'process',
      'info:作品文件信息（含音频时长）由后台扫描队列继续处理，不影响本次扫描结果',
      'finish:扫描完成: 新增 1 个，跳过 3 个，失败 2 个.',
      'flush',
      'idle',
      'destroy',
      'exit:0',
    ]);
  });

  it('有更新时汇总文案带「更新 N 个」', async () => {
    const { deps, calls } = scanDeps({ processFolders: async () => ({ added: 0, failed: 0, skipped: 0, updated: 4 }) });
    await runScanPhases(deps);
    assert.ok(calls.some((c) => c === 'finish:扫描完成: 更新 4 个，新增 0 个，跳过 0 个，失败 0 个.'));
  });

  it('封面目录创建失败 → 直接 exit(1)，不继续', async () => {
    let fixCalled = false;
    const { deps, calls } = scanDeps({ ensureCoverFolder: () => false, fixVADatabase: async () => { fixCalled = true; return true; } });
    await runScanPhases(deps);
    assert.equal(fixCalled, false);
    assert.deepEqual(calls, ['exit:1']);
  });

  it('声优修复失败 → 仍完成流程但以 1 退出', async () => {
    const { deps, calls } = scanDeps({ fixVADatabase: async () => { calls.push('fixVA'); return false; } });
    await runScanPhases(deps);
    assert.equal(calls[calls.length - 1], 'exit:1');
    assert.ok(calls.includes('destroy'));
  });
});

describe('scannerWorkflow handleScanMessage', () => {
  it('SCAN_INIT_STATE 回发当前状态', () => {
    const sent: unknown[] = [];
    handleScanMessage({ emit: 'SCAN_INIT_STATE' }, {
      send: (m) => sent.push(m),
      exit: () => { throw new Error('should not exit'); },
      getState: () => ({ tasks: [1], failedTasks: [], mainLogs: [], results: [] }),
    });
    assert.deepEqual(sent, [{ event: 'SCAN_INIT_STATE', payload: { tasks: [1], failedTasks: [], mainLogs: [], results: [] } }]);
  });

  it('exit 消息记录错误并 exit(1)', () => {
    const { hooks, calls } = recordingHooks();
    const exits: number[] = [];
    handleScanMessage({ emit: 'x', exit: true }, { send: undefined, exit: (code) => exits.push(code), getState: () => ({}), hooks });
    assert.deepEqual(exits, [1]);
    assert.ok(calls.mainError.some((m) => m.includes('终止扫描进程')));
  });

  it('其他消息不做任何事', () => {
    let side = false;
    handleScanMessage({ emit: 'x' }, { send: () => { side = true; }, exit: () => { side = true; }, getState: () => ({}) });
    assert.equal(side, false);
  });
});

describe('scannerWorkflow insertCustomMetadataCore', () => {
  function customLocation(workRelPath: string, rename?: (oldRel: string, newRel: string) => Promise<void>): WorkLocation {
    return {
      provider: {
        kind: 'local',
        name: 'test',
        writable: true,
        rename: rename ?? (async () => {}),
      } as unknown as WorkLocation['provider'],
      rootFolderName: 'test',
      workRelPath,
      writable: true,
    };
  }

  it('成功：填 id → 改名 → 入库，返回带 code 的 meta', async () => {
    const { hooks, calls } = recordingHooks();
    const renamed: Array<[string, string]> = [];
    const inserted: Record<string, unknown>[] = [];
    const loc = customLocation('sub/CC000000', async (a, b) => { renamed.push([a, b]); });
    const result = await insertCustomMetadataCore('CC12345678', loc, true, {
      fillNewCustomMetaInfo: async () => {},
      insertWorkMetadata: async (m) => { inserted.push(m); },
      defaultVA: { id: 'n/a' },
      hooks,
    });
    assert.ok(result);
    assert.equal(result?.code, 'CC12345678');
    assert.equal(result?.dir, 'sub/CC12345678');
    // 自定义作品没有原始作品，original_work_id 必须指向自身，避免与所有 CC 作品同组
    // CC12345678 换算成作品 id 是 3000012345678（CC 类型高位 + 数字部分）
    assert.equal(result?.original_work_id, 3000012345678);
    assert.equal(inserted[0].original_work_id, 3000012345678);
    assert.deepEqual(renamed, [['sub/CC000000', 'sub/CC12345678']]);
    assert.equal(inserted.length, 1);
    assert.ok(calls.taskAdd.includes('CC12345678'));
    assert.ok(calls.taskInfo.some(([, m]) => m.includes('修改原文件夹名称')));
  });

  it('文件夹名已是分配到的番号：跳过改名直接入库', async () => {
    const { hooks, calls } = recordingHooks();
    let renameCalled = false;
    const inserted: Record<string, unknown>[] = [];
    // 目录名与 code 一致（用户直接按番号建目录），此时没有可改的东西
    const result = await insertCustomMetadataCore('CC12345678', customLocation('CC12345678', async () => { renameCalled = true; }), false, {
      fillNewCustomMetaInfo: async () => {},
      insertWorkMetadata: async (m) => { inserted.push(m); },
      defaultVA: {},
      hooks,
    });
    assert.ok(result);
    assert.equal(result?.dir, 'CC12345678');
    assert.equal(renameCalled, false, '同名时不应调用 rename（Windows 上 rename(a,a) 会因占用报 EPERM）');
    assert.equal(inserted.length, 1);
    assert.ok(calls.taskInfo.some(([, m]) => m.includes('无需修改')));
  });

  it('fillNewCustomMetaInfo 重新分配 id 后 original_work_id 仍指向自身', async () => {
    const { hooks } = recordingHooks();
    const inserted: Record<string, unknown>[] = [];
    const reassignedId = 3000000000001;
    const result = await insertCustomMetadataCore('CC000000', customLocation('CC000000'), false, {
      fillNewCustomMetaInfo: async (meta) => { meta.id = reassignedId; },
      insertWorkMetadata: async (m) => { inserted.push(m); },
      defaultVA: {},
      hooks,
    });
    assert.equal(result?.id, reassignedId);
    assert.equal(result?.original_work_id, reassignedId);
    assert.equal(inserted[0].original_work_id, reassignedId);
  });

  it('改名失败放弃入库返回 null，不写 t_work', async () => {
    const { hooks, calls } = recordingHooks();
    let inserted = false;
    const result = await insertCustomMetadataCore('CC12345678', customLocation('CC000000', async () => { throw new Error('rename boom'); }), false, {
      fillNewCustomMetaInfo: async () => {},
      insertWorkMetadata: async () => { inserted = true; },
      defaultVA: {},
      hooks,
    });
    assert.equal(result, null);
    assert.equal(inserted, false);
    assert.ok(calls.taskError.some(([, m]) => m.includes('重命名作品文件夹失败')));
  });

  it('入库失败返回 null', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await insertCustomMetadataCore('CC12345678', customLocation('CC000000'), false, {
      fillNewCustomMetaInfo: async () => {},
      insertWorkMetadata: async () => { throw new Error('insert boom'); },
      defaultVA: {},
      hooks,
    });
    assert.equal(result, null);
    assert.ok(calls.taskError.some(([, m]) => m.includes('元数据添加失败')));
  });
});

describe('scannerWorkflow getCoverImageCore', () => {
  function coverDeps(overrides: Partial<CoverImageDeps> = {}): CoverImageDeps {
    return {
      getDlsiteCoverUrls: async () => ({ main: 'd/main', sam: 'd/sam', '240x240': 'd/240' }),
      getAsmrCoverUrls: async () => null,
      fetchImage: async () => ({ data: Buffer.from('x') }),
      saveImage: async () => {},
      ...overrides,
    };
  }

  it('全部 URL 都下载成功 → added', async () => {
    const saved: string[] = [];
    const result = await getCoverImageCore('RJ123456', ['main', 'sam', '240x240'], coverDeps({
      saveImage: async (_d, _c, type) => { saved.push(type); },
    }));
    assert.equal(result, 'added');
    assert.deepEqual(saved.sort(), ['240x240', 'main', 'sam']);
  });

  it('DLsite 无 URL 时用 ASMR ONE 补主图 → added', async () => {
    const result = await getCoverImageCore('RJ123456', ['main'], coverDeps({
      getDlsiteCoverUrls: async () => ({}),
      getAsmrCoverUrls: async () => ({ main: 'a/main' }),
    }));
    assert.equal(result, 'added');
  });

  it('DLsite 下载失败时用 ASMR ONE 补主图 → added', async () => {
    const result = await getCoverImageCore('RJ123456', ['main'], coverDeps({
      getDlsiteCoverUrls: async () => ({ main: 'd/main' }),
      getAsmrCoverUrls: async () => ({ main: 'a/main' }),
      fetchImage: async (url) => {
        if (url.startsWith('d/')) throw new Error('dl boom');
        return { data: Buffer.from('x') };
      },
    }));
    assert.equal(result, 'added');
  });

  it('ASMR ONE 返回 null → failed 并记录 task/main 警告', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await getCoverImageCore('RJ123456', ['main'], coverDeps({
      getDlsiteCoverUrls: async () => ({}),
      getAsmrCoverUrls: async () => null,
      hooks,
    }));
    assert.equal(result, 'failed');
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('ASMR ONE 获取封面 URL 失败')));
    assert.ok(calls.mainWarn.some((m) => m.includes('ASMR ONE 获取封面 URL 失败')));
  });

  it('ASMR ONE 无该类型 URL → 跳过并 failed', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await getCoverImageCore('RJ123456', ['main'], coverDeps({
      getDlsiteCoverUrls: async () => ({}),
      getAsmrCoverUrls: async () => ({}),
      hooks,
    }));
    assert.equal(result, 'failed');
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('没有封面 main 的 URL')));
  });

  it('只缺非主图（sam）时 ASMR 补齐即可 added', async () => {
    const result = await getCoverImageCore('RJ123456', ['sam'], coverDeps({
      getDlsiteCoverUrls: async () => ({}),
      getAsmrCoverUrls: async () => ({ sam: 'a/sam' }),
    }));
    assert.equal(result, 'added');
  });

  it('ASMR ONE 有 URL 但下载失败 → failed', async () => {
    const result = await getCoverImageCore('RJ123456', ['main'], {
      getDlsiteCoverUrls: async () => ({}),
      getAsmrCoverUrls: async () => ({ main: 'a/main' }),
      fetchImage: async () => { throw new Error('asmr boom'); },
      saveImage: async () => {},
    });
    assert.equal(result, 'failed');
  });

  it('主图下载抛错时记录「主图失败」并 failed', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await getCoverImageCore('RJ123456', ['main'], coverDeps({
      getDlsiteCoverUrls: async () => ({ main: 'd/main' }),
      getAsmrCoverUrls: async () => null,
      fetchImage: async () => { throw new Error('net boom'); },
      hooks,
    }));
    assert.equal(result, 'failed');
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('主图失败')));
    assert.ok(calls.mainWarn.length >= 1);
  });

  it('240x240 也算主图', async () => {
    const result = await getCoverImageCore('RJ123456', ['240x240'], coverDeps({
      getDlsiteCoverUrls: async () => ({ '240x240': 'd/240' }),
    }));
    assert.equal(result, 'added');
  });
});

describe('scannerWorkflow fetchCoverForWorkCore', () => {
  it('作品不存在 → failed', async () => {
    const result = await fetchCoverForWorkCore(123456, {
      getWork: async () => undefined,
      coverFolderDir: '/covers',
      getCoverImage: async () => 'added',
    });
    assert.equal(result, 'failed');
  });

  it('自定义作品 → skipped', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await fetchCoverForWorkCore(123456, {
      getWork: async () => ({ is_custom_meta: 1 }),
      coverFolderDir: '/covers',
      getCoverImage: async () => 'added',
      hooks,
    });
    assert.equal(result, 'skipped');
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('自定义作品')));
  });

  it('封面完整 → skipped', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await fetchCoverForWorkCore(123456, {
      getWork: async () => ({}),
      coverFolderDir: '/covers',
      exists: () => true,
      getCoverImage: async () => 'added',
      hooks,
    });
    assert.equal(result, 'skipped');
    assert.ok(calls.taskInfo.some(([, m]) => m.includes('封面图片完整')));
  });

  it('有缺失时调用 getCoverImage 并记录任务', async () => {
    const { hooks, calls } = recordingHooks();
    const requested: string[] = [];
    const result = await fetchCoverForWorkCore(123456, {
      getWork: async () => ({}),
      coverFolderDir: '/covers',
      exists: (p) => p.endsWith('_main.jpg'),
      getCoverImage: async (_rjcode, types) => { requested.push(...types); return 'added'; },
      hooks,
    });
    assert.equal(result, 'added');
    assert.deepEqual(requested.sort(), ['240x240', 'sam']);
    assert.deepEqual(calls.taskAdd, ['RJ123456']);
    assert.deepEqual(calls.taskRemove, [['RJ123456', 'added']]);
  });

  it('下载失败返回 failed', async () => {
    const result = await fetchCoverForWorkCore(123456, {
      getWork: async () => ({}),
      coverFolderDir: '/covers',
      exists: () => false,
      getCoverImage: async () => 'failed',
    });
    assert.equal(result, 'failed');
  });
});

describe('scannerWorkflow getCoverImageCore skipFailed', () => {
  it('skipFailed=true 时缺主图返回 skipped 并记 mainWarn', async () => {
    const { hooks, calls } = recordingHooks();
    const result = await getCoverImageCore('RJ123456', ['main'], {
      getDlsiteCoverUrls: async () => ({}),
      getAsmrCoverUrls: async () => null,
      fetchImage: async () => ({ data: Buffer.from('x') }),
      saveImage: async () => {},
      hooks,
    }, true);
    assert.equal(result, 'skipped');
    assert.ok(calls.mainWarn.some((m) => m.includes('缺失部分图片')));
  });

  it('skipFailed=true 但主图成功仍返回 added', async () => {
    const result = await getCoverImageCore('RJ123456', ['main'], {
      getDlsiteCoverUrls: async () => ({ main: 'd/main' }),
      getAsmrCoverUrls: async () => null,
      fetchImage: async () => ({ data: Buffer.from('x') }),
      saveImage: async () => {},
    }, true);
    assert.equal(result, 'added');
  });
});

describe('scannerWorkflow makeUpdateScrapeFn', () => {
  it('按 mode 选择 dynamic / full', async () => {
    const fn = makeUpdateScrapeFn({
      scrapeDynamic: async (id) => ({ from: 'dynamic', id }),
      scrapeFull: async (id) => ({ from: 'full', id }),
    });
    assert.equal((await fn(1, 'dynamic'))?.from, 'dynamic');
    assert.equal((await fn(1, 'full'))?.from, 'full');
  });

  it('dynamic 同步异常被吞掉并记录 taskWarn', async () => {
    const { hooks, calls } = recordingHooks();
    const fn = makeUpdateScrapeFn({
      scrapeDynamic: () => { throw new Error('sync boom'); },
      scrapeFull: async () => null,
      hooks,
    });
    assert.equal(await fn(123456, 'dynamic'), undefined);
    assert.ok(calls.taskWarn.some(([, m]) => m.includes('获取动态元数据失败')));
  });
});




