/**
 * dlsite-new 的 4 个「真实数据触发不到」的分支，用 mock 服务器请求覆盖：
 *   1. static 响应为 null
 *   2. static 响应为空对象 {}
 *   3. 翻译作品从 parent 补 rate 的请求失败 → catch
 *   4. 原始作品社团替换的请求失败 → catch
 *
 * 做法：把 config.kikoeruMetaServerUrl 指向本地 mock（返回可控响应），
 * 并把对 dlsite.com 的请求改为抛错（模拟锁区），让多 URL 重试稳定回退到 mock。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { config } from '../../src/config';
import { codeToIdNumber } from '../../src/filesystem/idConverter';
import {
  newDLSiteStatic,
  newDLSiteDynamicExtended,
  newScrapeWorkMetadataFromDLsite,
} from '../../src/scraper/dlsite-new';

const requireHere = createRequire(__filename);
const axiosModule = requireHere('../../src/scraper/axios') as { retryGet: (url: string, cfg: unknown) => Promise<unknown> };
const realRetryGet = axiosModule.retryGet;

const A = 'RJ998001';
const D = 'RJ998101';
const PARENT_D = 'RJ998100';
const H = 'RJ998201';
const ORIGINAL = 'RJ998301';
const ORIGINAL_PARENT = 'RJ998300';

let staticByCode: Record<string, unknown> = {};
let dynamicByCode: Record<string, unknown> = {};
const staticFailCodes = new Set<string>();
const dynamicFailCodes = new Set<string>();

function staticData(extra: Record<string, unknown> = {}): unknown {
  return { data: [{ workno: 'X', product_name: 'T [x] | DLsite', maker_id: 'RG01060017', maker_name: 'Maker', age_category: 1, regist_date: '2020-01-01', ...extra }] };
}
function dynamicData(code: string, extra: Record<string, unknown> = {}): unknown {
  return { data: { [code]: { dl_count: '1', rate_average_2dp: 4.0, rate_count: 1, rate_count_detail: [], review_count: 0, price: 100, ...extra } } };
}

describe('dlsite-new 特殊分支（mock 服务器）', () => {
  let mock: MockServer;
  let prevMetaUrl: string;

  before(async () => {
    mock = await startMockServer((req, res) => {
      const url = req.url || '';
      if (url.startsWith('/api/static/')) {
        const code = decodeURIComponent(url.slice('/api/static/'.length).split('?')[0]);
        if (staticFailCodes.has(code)) { res.writeHead(500); res.end('err'); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(code in staticByCode ? staticByCode[code] : { data: [] }));
        return;
      }
      if (url.startsWith('/api/dynamic/')) {
        const code = decodeURIComponent(url.slice('/api/dynamic/'.length).split('?')[0]);
        if (dynamicFailCodes.has(code)) { res.writeHead(500); res.end('err'); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(code in dynamicByCode ? dynamicByCode[code] : { data: {} }));
        return;
      }
      res.writeHead(404); res.end('nope');
    });
    prevMetaUrl = config.kikoeruMetaServerUrl;
    config.kikoeruMetaServerUrl = mock.url;
    axiosModule.retryGet = async (url: string, cfg: unknown) => {
      if (url.includes('dlsite.com')) throw new Error('simulated DLsite block');
      return realRetryGet(url, cfg);
    };
  });

  after(async () => {
    axiosModule.retryGet = realRetryGet;
    config.kikoeruMetaServerUrl = prevMetaUrl;
    await mock.close();
  });

  it('static 响应 null 抛错', async () => {
    staticByCode = { [A]: { data: null } };
    await assert.rejects(() => newDLSiteStatic(A), /响应内容为空 \(null\/undefined\)/);
  });

  it('static 响应空对象抛错', async () => {
    staticByCode = { [A]: {} };
    await assert.rejects(() => newDLSiteStatic(A), /响应内容为空对象/);
  });

  it('翻译 parent 补 rate 请求失败走 catch', async () => {
    dynamicByCode = { [D]: dynamicData(D, { rate_average_2dp: 0, translation_info: { parent_workno: PARENT_D } }) };
    dynamicFailCodes.add(PARENT_D);
    const data = await newDLSiteDynamicExtended(codeToIdNumber(D));
    assert.equal(data.rate_average_2dp, 0);
    dynamicFailCodes.delete(PARENT_D);
  });

  it('原始作品社团替换请求失败走 catch，保留自身社团', async () => {
    staticByCode = {
      [H]: staticData({ translation_info: { original_workno: ORIGINAL }, creaters: { voice_by: [{ name: 'VA One' }] } }),
    };
    dynamicByCode = { [H]: dynamicData(H) };
    staticFailCodes.add(ORIGINAL);
    staticFailCodes.add(ORIGINAL_PARENT);
    const meta = await newScrapeWorkMetadataFromDLsite(codeToIdNumber(H));
    assert.equal(meta.circle.name, 'Maker');
    staticFailCodes.delete(ORIGINAL);
    staticFailCodes.delete(ORIGINAL_PARENT);
  });
});
