import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import manifest from './routes.manifest.json';
import { collectAppRoutes } from '../helpers/routes';

describe('路由清单门禁', () => {
  it('app 实际路由与 manifest 完全一致', () => {
    const actual = collectAppRoutes();
    const expected = manifest as string[];
    const expectedSet = new Set(expected);
    const actualSet = new Set(actual);

    const added = actual.filter((r) => !expectedSet.has(r));
    const removed = expected.filter((r) => !actualSet.has(r));

    assert.deepEqual(added, [], '有新增路由未登记到 test/contract/routes.manifest.json：' + added.join(', '));
    assert.deepEqual(removed, [], 'manifest 中的路由在 app 中已不存在：' + removed.join(', '));
    assert.equal(actual.length, expected.length);
  });
});
