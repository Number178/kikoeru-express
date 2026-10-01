import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseScanRootFolders,
  parseIncludeOrphanWorks,
  parseScanScopePayload,
  isRootFolderSelected,
  filterByScanScope,
  applyRootFolderFilter,
  describeScanScope,
} from '../../src/filesystem/scanScope';

describe('scanScope', () => {
  it('parseScanRootFolders：数组去空/去空白/过滤非字符串', () => {
    assert.deepEqual(parseScanRootFolders([' a ', 'b', 1, '', '  c  '] as unknown as string[]), ['a', 'b', 'c']);
    assert.deepEqual(parseScanRootFolders('a, b ,, c'), ['a', 'b', 'c']);
    assert.deepEqual(parseScanRootFolders(null), []);
    assert.deepEqual(parseScanRootFolders(undefined), []);
  });

  it('parseIncludeOrphanWorks：布尔与字符串', () => {
    assert.equal(parseIncludeOrphanWorks(true), true);
    assert.equal(parseIncludeOrphanWorks(false), false);
    assert.equal(parseIncludeOrphanWorks('1'), true);
    assert.equal(parseIncludeOrphanWorks('true'), true);
    assert.equal(parseIncludeOrphanWorks('TRUE'), true);
    assert.equal(parseIncludeOrphanWorks('0'), false);
    assert.equal(parseIncludeOrphanWorks(undefined), false);
  });

  it('parseScanScopePayload 与空范围语义', () => {
    assert.deepEqual(parseScanScopePayload({ rootFolders: ['x'] }), ['x']);
    assert.deepEqual(parseScanScopePayload(null), []);
    assert.deepEqual(parseScanScopePayload({}), []);
  });

  it('isRootFolderSelected / filterByScanScope / describeScanScope', () => {
    assert.equal(isRootFolderSelected('a', []), true);
    assert.equal(isRootFolderSelected('a', ['a']), true);
    assert.equal(isRootFolderSelected('b', ['a']), false);

    const items = [{ name: 'a' }, { name: 'b' }];
    assert.equal(filterByScanScope(items, []).length, 2);
    assert.deepEqual(filterByScanScope(items, ['b']), [{ name: 'b' }]);

    assert.equal(describeScanScope([]), '全部媒体库');
    assert.match(describeScanScope(['a', 'b']), /a/);
  });

  it('applyRootFolderFilter：空范围不加条件，非空加 whereIn', () => {
    const calls: Array<[string, unknown[]]> = [];
    const query = {
      whereIn(column: string, values: unknown[]) { calls.push([column, values]); return this; },
    };
    const same = applyRootFolderFilter(query, []);
    assert.equal(same, query);
    assert.equal(calls.length, 0);

    applyRootFolderFilter(query, ['a']);
    assert.deepEqual(calls, [['root_folder', ['a']]]);
  });
});
