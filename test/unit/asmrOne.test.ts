/** asmrOne：候选 URL 选择、缓存命中、封面字段缺失/异常、va id 转 UUID。 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import * as axiosModule from '../../src/scraper/axios';
import { scrapeWorkMetadataFromAsmrOne, getCoverUrlsFromAsmrOne } from '../../src/scraper/asmrOne';
import { nameToUUID } from '../../src/scraper/utils';

interface MutableAxios { retryGet: (url: string, opts?: unknown) => Promise<{ data: unknown }> }
const mutable = axiosModule as unknown as MutableAxios;
const original = mutable.retryGet;

describe('asmrOne', () => {
  after(() => { mutable.retryGet = original; });

  it('首次调用：候选 URL 探测成功并提取封面', async () => {
    mutable.retryGet = async (url: string) => {
      if (url.endsWith('/api/workInfo/1')) return { data: { ok: true } }; // 候选探测
      return { data: { mainCoverUrl: 'm', samCoverUrl: 's', thumbnailCoverUrl: 't' } };
    };
    const urls = await getCoverUrlsFromAsmrOne(123456);
    assert.deepEqual(urls, { main: 'm', sam: 's', '240x240': 't' });
  });

  it('缓存命中：workInfo 无封面字段返回 null', async () => {
    mutable.retryGet = async () => ({ data: {} });
    assert.equal(await getCoverUrlsFromAsmrOne(123456), null);
  });

  it('缓存命中：workInfo 抛错走 catch 返回 null', async () => {
    mutable.retryGet = async () => { throw new Error('asmr boom'); };
    assert.equal(await getCoverUrlsFromAsmrOne(123456), null);
  });

  it('scrapeWorkMetadataFromAsmrOne：va id 强制转 UUID 并写入 original_work_id', async () => {
    mutable.retryGet = async () => ({ data: { vas: [{ id: 'orig-id', name: 'かの仔' }] } });
    const data = await scrapeWorkMetadataFromAsmrOne(123456);
    assert.equal((data.vas as Array<{ id: string }>)[0].id, nameToUUID('かの仔'));
    assert.equal(data.original_work_id, 123456);
  });
});
