/** version 路由的分支：mock 掉 axios，覆盖 GitHub 成功 / 节流 / 空数据 / 失败。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson } from '../helpers/http';
import { config } from '../../src/config';

const requireHere = createRequire(__filename);
const axiosModule = requireHere('axios') as {
  get: (url: string) => Promise<{ data: unknown }>;
  all: (arr: unknown[]) => Promise<unknown[]>;
  spread: (fn: (...a: unknown[]) => unknown) => (arr: unknown[]) => unknown;
};
const originals = { get: axiosModule.get, all: axiosModule.all, spread: axiosModule.spread };

function withNow(now: number, fn: () => Promise<unknown>): Promise<unknown> {
  const real = Date.now;
  Date.now = () => now;
  return fn().finally(() => { Date.now = real; });
}

describe('version 分支（mock GitHub）', () => {
  let app: TestApp;
  let baseNow: number;

  before(async () => {
    app = await startTestApp();
    baseNow = Date.now();
    axiosModule.all = (arr: unknown[]) => Promise.all(arr);
    axiosModule.spread = (fn: (...a: unknown[]) => unknown) => (arr: unknown[]) => fn(...arr);
  });
  after(async () => {
    axiosModule.get = originals.get;
    axiosModule.all = originals.all;
    axiosModule.spread = originals.spread;
    await app.close();
  });

  it('无缓存时请求 GitHub 并计算更新', async () => {
    config.checkBetaUpdate = false;
    axiosModule.get = async (url: string) => ({ data: url.endsWith('/latest') ? { tag_name: 'v99.0.0' } : [{ tag_name: 'v99.0.0' }] });
    const res = await withNow(baseNow, () => getJson(app.baseUrl + '/api/version')) as { status: number; body: { latest_stable?: string; update_available?: boolean } };
    assert.equal(res.status, 200);
    assert.equal(res.body.latest_stable, 'v99.0.0');
    assert.equal(res.body.update_available, true);
  });

  it('5 分钟内命中节流缓存', async () => {
    const res = await withNow(baseNow + 60 * 1000, () => getJson(app.baseUrl + '/api/version')) as { body: { latest_stable?: string } };
    assert.equal(res.body.latest_stable, 'v99.0.0');
  });

  it('超过 5 分钟且 checkBetaUpdate=true 走 release 比较', async () => {
    config.checkBetaUpdate = true;
    axiosModule.get = async (url: string) => ({ data: url.endsWith('/latest') ? { tag_name: 'v1.0.0' } : [{ tag_name: 'v99.0.0' }] });
    const res = await withNow(baseNow + 7 * 60 * 1000, () => getJson(app.baseUrl + '/api/version')) as { body: { latest_release?: string; update_available?: boolean } };
    assert.equal(res.body.latest_release, 'v99.0.0');
    assert.equal(res.body.update_available, true);
    config.checkBetaUpdate = false;
  });

  it('GitHub 返回空数据回退节流响应', async () => {
    axiosModule.get = async () => ({ data: {} });
    const res = await withNow(baseNow + 14 * 60 * 1000, () => getJson(app.baseUrl + '/api/version'));
    assert.equal((res as { status: number }).status, 200);
  });

  it('GitHub 请求失败回退节流响应', async () => {
    axiosModule.get = async () => { throw new Error('network'); };
    const res = await withNow(baseNow + 21 * 60 * 1000, () => getJson(app.baseUrl + '/api/version'));
    assert.equal((res as { status: number }).status, 200);
  });
});
