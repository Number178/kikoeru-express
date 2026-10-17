/** scannerModules 拆出的纯逻辑：去重/分类/清理范围/SQL/封面/自定义元数据/更新模式/汇总文案。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import knexFactory from 'knex';
import {
  uniqueFolderListSeparate,
  partitionScanFolders,
  resolveCleanupScope,
  buildCleanupQuery,
  getLostCoverTypes,
  resolveCoverResult,
  resolveProcessFolderResult,
  buildCustomInitMeta,
  computeRenamedCustomPath,
  resolveUpdateScrapeMode,
  findUnavailableSelectedProviders,
  resolveCoverScanDecision,
  shouldRunFixVA,
  formatScanSummary,
  formatUpdateSummary,
  formatCoverScanSummary,
  formatCleanupSummary,
} from '../../src/filesystem/scannerLogic';
import type { CleanupScopeInput } from '../../src/filesystem/scannerLogic';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
import type { ScanFolder } from '../../src/filesystem/utils';

let seq = 0;
function folder(code: string, relativePath = `dir-${++seq}/${code}`, rootFolderName = 'test'): ScanFolder {
  return {
    provider: {} as unknown as ScanFolder['provider'],
    relativePath,
    rootFolderName,
    code,
  };
}

describe('scannerLogic uniqueFolderListSeparate', () => {
  it('空数组', () => {
    assert.deepEqual(uniqueFolderListSeparate([]), { uniqueList: [], duplicateSet: {} });
  });

  it('无重复时原样返回', () => {
    const a = folder('RJ000001');
    const b = folder('RJ000002');
    const { uniqueList, duplicateSet } = uniqueFolderListSeparate([a, b]);
    assert.deepEqual(uniqueList, [a, b]);
    assert.deepEqual(duplicateSet, {});
  });

  it('重复项保留最后一个，之前的进入 duplicateSet', () => {
    const first = folder('RJ000001', 'a/RJ000001');
    const second = folder('RJ000001', 'b/RJ000001');
    const other = folder('RJ000002');
    const { uniqueList, duplicateSet } = uniqueFolderListSeparate([first, second, other]);
    assert.deepEqual(uniqueList, [second, other]);
    assert.deepEqual(duplicateSet, { RJ000001: [first] });
  });

  it('三个同号只保留最后一个，前两个进入 duplicateSet', () => {
    const a = folder('RJ000001', 'a/RJ000001');
    const b = folder('RJ000001', 'b/RJ000001');
    const c = folder('RJ000001', 'c/RJ000001');
    const { uniqueList, duplicateSet } = uniqueFolderListSeparate([a, b, c]);
    assert.deepEqual(uniqueList, [c]);
    assert.deepEqual(duplicateSet, { RJ000001: [a, b] });
  });

  it('多个互不相同的重复组', () => {
    const a1 = folder('RJ000001', 'a1');
    const a2 = folder('RJ000001', 'a2');
    const b1 = folder('RJ000002', 'b1');
    const b2 = folder('RJ000002', 'b2');
    const { uniqueList, duplicateSet } = uniqueFolderListSeparate([a1, a2, b1, b2]);
    assert.deepEqual(uniqueList, [a2, b2]);
    assert.deepEqual(duplicateSet, { RJ000001: [a1], RJ000002: [b1] });
  });
});

describe('scannerLogic partitionScanFolders', () => {
  it('按自定义番号谓词分组', () => {
    const isCustom = (code: string) => code.startsWith('CC');
    const cc = folder('CC12345678');
    const rj = folder('RJ000001');
    const bj = folder('BJ000002');
    const { customCodeFolder, dlsiteCodeFolder } = partitionScanFolders([cc, rj, bj], isCustom);
    assert.deepEqual(customCodeFolder, [cc]);
    assert.deepEqual(dlsiteCodeFolder, [rj, bj]);
  });

  it('全为空', () => {
    const result = partitionScanFolders([], () => false);
    assert.deepEqual(result, { customCodeFolder: [], dlsiteCodeFolder: [] });
  });
});

describe('scannerLogic resolveCleanupScope', () => {
  const base: CleanupScopeInput = { configuredRootFolders: ['a', 'b'], selectedRootFolders: [], allRootFolders: false, includeOrphanWorks: false };

  it('全选 = 全部已配置媒体库', () => {
    const scope = resolveCleanupScope({ ...base, allRootFolders: true });
    assert.deepEqual(scope.scopedRootFolders, ['a', 'b']);
    assert.equal(scope.mode, 'scoped');
  });

  it('勾选了部分媒体库', () => {
    const scope = resolveCleanupScope({ ...base, selectedRootFolders: ['b'] });
    assert.deepEqual(scope.scopedRootFolders, ['b']);
    assert.equal(scope.mode, 'scoped');
  });

  it('一个都没勾且不清理孤儿 → none', () => {
    const scope = resolveCleanupScope(base);
    assert.deepEqual(scope.scopedRootFolders, []);
    assert.equal(scope.mode, 'none');
  });

  it('一个都没勾但清理孤儿 → orphans', () => {
    const scope = resolveCleanupScope({ ...base, includeOrphanWorks: true });
    assert.equal(scope.mode, 'orphans');
    assert.deepEqual(scope.configuredRootFolders, ['a', 'b']);
  });

  it('全选且无已配置媒体库、不清理孤儿 → none', () => {
    const scope = resolveCleanupScope({ configuredRootFolders: [], selectedRootFolders: [], allRootFolders: true, includeOrphanWorks: false });
    assert.equal(scope.mode, 'none');
  });

  it('全选且无已配置媒体库、清理孤儿 → orphans', () => {
    const scope = resolveCleanupScope({ configuredRootFolders: [], selectedRootFolders: [], allRootFolders: true, includeOrphanWorks: true });
    assert.equal(scope.mode, 'orphans');
  });

  it('勾选 + 清理孤儿 → scoped', () => {
    const scope = resolveCleanupScope({ ...base, selectedRootFolders: ['a'], includeOrphanWorks: true });
    assert.equal(scope.mode, 'scoped');
    assert.equal(scope.includeOrphanWorks, true);
  });
});

describe('scannerLogic buildCleanupQuery', () => {
  const knex = knexFactory({ client: 'sqlite3', useNullAsDefault: true });

  it('none 生成恒假条件', () => {
    const scope = resolveCleanupScope({ configuredRootFolders: [], selectedRootFolders: [], allRootFolders: false, includeOrphanWorks: false });
    const sql = buildCleanupQuery(knex, scope).toSQL();
    assert.match(sql.sql, /1 = 0/);
    assert.deepEqual(sql.bindings, []);
  });

  it('orphans 用 not in 排除已配置媒体库', () => {
    const scope = resolveCleanupScope({ configuredRootFolders: ['a', 'b'], selectedRootFolders: [], allRootFolders: false, includeOrphanWorks: true });
    const sql = buildCleanupQuery(knex, scope).toSQL();
    assert.match(sql.sql, /not in/);
    assert.deepEqual(sql.bindings, ['a', 'b']);
  });

  it('scoped 不带孤儿时只 where in', () => {
    const scope = resolveCleanupScope({ configuredRootFolders: ['a', 'b'], selectedRootFolders: ['b'], allRootFolders: false, includeOrphanWorks: false });
    const sql = buildCleanupQuery(knex, scope).toSQL();
    assert.match(sql.sql, /in \(\?\)/);
    assert.doesNotMatch(sql.sql, /not in/);
    assert.deepEqual(sql.bindings, ['b']);
  });

  it('scoped + 孤儿时 where in 或 not in', () => {
    const scope = resolveCleanupScope({ configuredRootFolders: ['a', 'b'], selectedRootFolders: ['b'], allRootFolders: false, includeOrphanWorks: true });
    const sql = buildCleanupQuery(knex, scope).toSQL();
    assert.match(sql.sql, /in \(\?\)/);
    assert.match(sql.sql, /not in/);
    assert.match(sql.sql, / or /);
    assert.deepEqual(sql.bindings, ['b', 'a', 'b']);
  });
});

describe('scannerLogic getLostCoverTypes', () => {
  it('注入 exists 判定缺失类型（保持 main/sam/240x240 顺序）', () => {
    // 实现用 path.join 拼路径，期望值同样用 path.join 拼，避免 Windows 上的分隔符差异
    const present = new Set([path.join('/covers', 'RJ000001_img_main.jpg')]);
    const lost = getLostCoverTypes('RJ000001', '/covers', (p) => present.has(p));
    assert.deepEqual(lost, ['sam', '240x240']);
  });

  it('全部存在 → 空', () => {
    assert.deepEqual(getLostCoverTypes('RJ000001', '/covers', () => true), []);
  });

  it('全部缺失 → 三种', () => {
    assert.deepEqual(getLostCoverTypes('RJ000001', '/covers', () => false), ['main', 'sam', '240x240']);
  });

  it('默认用 fs.existsSync 检查真实目录', () => {
    const dir = fs.mkdtempSync(path.join(TEST_MEDIA_ROOT, 'cover-logic-'));
    try {
      fs.writeFileSync(path.join(dir, 'RJ000001_img_main.jpg'), 'x');
      assert.deepEqual(getLostCoverTypes('RJ000001', dir), ['sam', '240x240']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scannerLogic resolveCoverResult', () => {
  it('请求含主图且主图成功 → added', () => {
    assert.equal(resolveCoverResult(['main', 'sam'], ['main']), 'added');
  });

  it('请求含主图但主图失败 → failed（即使 sam 成功）', () => {
    assert.equal(resolveCoverResult(['main', 'sam'], ['sam']), 'failed');
  });

  it('240x240 算主图', () => {
    assert.equal(resolveCoverResult(['sam', '240x240'], ['240x240']), 'added');
    assert.equal(resolveCoverResult(['sam', '240x240'], ['sam']), 'failed');
  });

  it('只请求非主图时任一成功即 added', () => {
    assert.equal(resolveCoverResult(['sam'], ['sam']), 'added');
    assert.equal(resolveCoverResult(['sam'], []), 'failed');
  });
});

describe('scannerLogic resolveProcessFolderResult', () => {
  it('skipped：已存在→skipped，新作品→added', () => {
    assert.equal(resolveProcessFolderResult('skipped', true), 'skipped');
    assert.equal(resolveProcessFolderResult('skipped', false), 'added');
  });

  it('added / failed / 未知值', () => {
    assert.equal(resolveProcessFolderResult('added', false), 'added');
    assert.equal(resolveProcessFolderResult('added', true), 'added');
    assert.equal(resolveProcessFolderResult('failed', false), 'failed');
    assert.equal(resolveProcessFolderResult('whatever', false), 'failed');
  });
});

describe('scannerLogic 自定义作品元数据', () => {
  const va = { id: 'n/a', name: 'N/A' };

  it('buildCustomInitMeta 去掉文件夹名里的 CC 番号并带默认声优', () => {
    const meta = buildCustomInitMeta({
      workRelPath: 'sub/CC12345678',
      rootFolderName: 'lib',
      hasLyric: true,
      id: 12345678,
      defaultVA: va,
    }) as Record<string, unknown>;
    assert.equal(meta.title, '');
    assert.deepEqual(meta.vas, [va]);
    assert.deepEqual(meta.circle, { id: 0, name: '自定义社团' });
    assert.equal(meta.rootFolderName, 'lib');
    assert.equal(meta.dir, 'sub/CC12345678');
    assert.equal(meta.lyric_status, 'local');
    assert.equal(meta.id, 12345678);
    assert.equal(meta.code, '');
    assert.equal(meta.nsfw, true);
    // 没有原始作品时 original_work_id 指向自身，否则所有 CC 作品会落进同一关联分组
    assert.equal(meta.original_work_id, 12345678);
  });

  it('buildCustomInitMeta 保留番号之外的文件名 / 无字幕', () => {
    const meta = buildCustomInitMeta({ workRelPath: '[CC12345678] 标题', rootFolderName: 'lib', hasLyric: false, id: 1, defaultVA: va }) as Record<string, unknown>;
    assert.equal(meta.title, '[] 标题');
    assert.equal(meta.lyric_status, '');
  });

  it('computeRenamedCustomPath 顶层 / 子目录 / 带后缀', () => {
    assert.deepEqual(computeRenamedCustomPath('CC12345678', 'RJ999999'), {
      basename: 'CC12345678', newBasename: 'RJ999999', newWorkRelPath: 'RJ999999',
    });
    assert.deepEqual(computeRenamedCustomPath('sub/CC12345678', 'RJ999999'), {
      basename: 'CC12345678', newBasename: 'RJ999999', newWorkRelPath: 'sub/RJ999999',
    });
    assert.deepEqual(computeRenamedCustomPath('CC12345678_extra', 'RJ999999'), {
      basename: 'CC12345678_extra', newBasename: 'RJ999999_extra', newWorkRelPath: 'RJ999999_extra',
    });
  });

  it('computeRenamedCustomPath 无 CC 番号时保持原名', () => {
    assert.deepEqual(computeRenamedCustomPath('sub/RJ123456', 'RJ999999'), {
      basename: 'RJ123456', newBasename: 'RJ123456', newWorkRelPath: 'sub/RJ123456',
    });
  });
});

describe('scannerLogic resolveUpdateScrapeMode', () => {
  it('默认仅动态', () => {
    assert.equal(resolveUpdateScrapeMode(), 'dynamic');
    assert.equal(resolveUpdateScrapeMode({}), 'dynamic');
    assert.equal(resolveUpdateScrapeMode({ includeVA: false }), 'dynamic');
  });

  it('任一扩展选项 → static + dynamic', () => {
    assert.equal(resolveUpdateScrapeMode({ includeVA: true }), 'full');
    assert.equal(resolveUpdateScrapeMode({ includeTags: true }), 'full');
    assert.equal(resolveUpdateScrapeMode({ includeNSFW: true }), 'full');
    assert.equal(resolveUpdateScrapeMode({ refreshAll: true }), 'full');
  });
});

describe('scannerLogic findUnavailableSelectedProviders', () => {
  it('未选中的缺失媒体库不提示', () => {
    assert.deepEqual(findUnavailableSelectedProviders([], [{ name: 'a' }]), []);
  });

  it('按勾选顺序返回未就绪的媒体库', () => {
    assert.deepEqual(
      findUnavailableSelectedProviders(['a', 'missing1', 'b', 'missing2'], [{ name: 'a' }, { name: 'b' }]),
      ['missing1', 'missing2'],
    );
  });

  it('全部就绪 → 空', () => {
    assert.deepEqual(findUnavailableSelectedProviders(['a'], [{ name: 'a' }]), []);
  });
});

describe('scannerLogic resolveCoverScanDecision', () => {
  it('自定义作品优先跳过', () => {
    assert.equal(resolveCoverScanDecision(true, []), 'skip-custom');
    assert.equal(resolveCoverScanDecision(true, ['main']), 'skip-custom');
  });

  it('封面完整 → skip-complete', () => {
    assert.equal(resolveCoverScanDecision(false, []), 'skip-complete');
  });

  it('有缺失 → process', () => {
    assert.equal(resolveCoverScanDecision(false, ['main']), 'process');
  });
});

describe('scannerLogic shouldRunFixVA', () => {
  it('需要锁存在且开关为真', () => {
    assert.equal(shouldRunFixVA(true, true), true);
    assert.equal(shouldRunFixVA(false, true), false);
    assert.equal(shouldRunFixVA(true, false), false);
    assert.equal(shouldRunFixVA(true, undefined), false);
  });
});

describe('scannerLogic 汇总文案', () => {
  it('formatScanSummary 有/无更新两种', () => {
    assert.equal(formatScanSummary({ added: 1, failed: 2, skipped: 3, updated: 0 }), '扫描完成: 新增 1 个，跳过 3 个，失败 2 个.');
    assert.equal(formatScanSummary({ added: 1, failed: 2, skipped: 3, updated: 4 }), '扫描完成: 更新 4 个，新增 1 个，跳过 3 个，失败 2 个.');
  });

  it('formatUpdateSummary', () => {
    assert.equal(formatUpdateSummary({ updated: 5, failed: 1 }), '扫描完成: 更新 5 个，失败 1 个.');
  });

  it('formatCoverScanSummary', () => {
    assert.equal(formatCoverScanSummary({ added: 1, skipped: 2, failed: 3 }), '扫描完成: 补齐 1 个，跳过 2 个，失败 3 个.');
  });

  it('formatCleanupSummary', () => {
    assert.equal(formatCleanupSummary({ removed: 1, kept: 2, failed: 3 }), '清理完成: 移除 1 个，保留 2 个，失败 3 个.');
  });
});
