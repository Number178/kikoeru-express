/** hvdb：HTML 解析、解析失败与 error.response/request/普通错误分支。 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import * as axiosModule from '../../src/scraper/axios';
import { scrapeWorkMetadataFromHVDB } from '../../src/scraper/hvdb';

interface MutableAxios { retryGet: (url: string, opts?: unknown) => Promise<{ data: unknown }> }
const mutable = axiosModule as unknown as MutableAxios;
const original = mutable.retryGet;

describe('hvdb', () => {
  after(() => { mutable.retryGet = original; });

  it('解析 tags/vas 并返回元数据', async () => {
    mutable.retryGet = async () => ({
      data: '<html><body>'
        + '<input id="Name" value="Title" />'
        + '<a class="detailCircle" href="/Circle/123">社团 / x</a>'
        + '<a href="/TagWorks/1">tag1</a>'
        + '<a href="/CVWorks/2">かの仔</a>'
        + '<a href="/CVWorks/3">Alice</a>' // 含字母，应被过滤
        + '</body></html>',
    });
    const work = await scrapeWorkMetadataFromHVDB(123456);
    assert.equal(work.title, 'Title');
    assert.equal(work.id, 123456);
    assert.equal(work.tags.length, 1);
    assert.equal(work.vas.length, 1);
    assert.equal(work.circle.name, '社团');
  });

  it('tags/vas 都为空时 reject 解析失败', async () => {
    mutable.retryGet = async () => ({ data: '<html></html>' });
    await assert.rejects(() => scrapeWorkMetadataFromHVDB(123456), /Couldn't parse data/);
  });

  it('error.response 分支', async () => {
    mutable.retryGet = async () => { throw { response: { status: 404 } }; };
    await assert.rejects(() => scrapeWorkMetadataFromHVDB(123456), /received: 404/);
  });

  it('error.request 分支', async () => {
    mutable.retryGet = async () => { throw { request: {} }; };
    await assert.rejects(() => scrapeWorkMetadataFromHVDB(123456));
  });

  it('普通错误分支', async () => {
    mutable.retryGet = async () => { throw new Error('plain boom'); };
    await assert.rejects(() => scrapeWorkMetadataFromHVDB(123456), /plain boom/);
  });
});
