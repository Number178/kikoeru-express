import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest, request } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { getCoverPath } from '../../src/filesystem/utils';
import { knex } from '../../src/database/db';
import * as dlsiteNew from '../../src/scraper/dlsite-new';

const ffmpegAvailable = hasFfmpeg();

describe('edit 作品编辑', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('POST /edit/work/:id 改标题', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'BeforeEdit', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/edit/work/' + seeded.workId, 'POST', { title: 'AfterEdit' });
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, true);

    const detail = await getJson(app.baseUrl + '/api/work/' + seeded.workId);
    assert.equal((detail.body as { title?: string }).title, 'AfterEdit');
  });

  it('POST /edit/work/:id 非整数 id 返回 400', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/edit/work/abc', 'POST', { title: 'x' });
    assert.equal(res.status, 400);
  });

  it('POST /edit/img/:id 非 jpeg 返回 500', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'ImgWork', duration: 2 });
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('not an image')], { type: 'text/plain' }), 'a.txt');
    const res = await request(app.baseUrl + '/api/edit/img/' + seeded.workId, { method: 'POST', body: form });
    assert.equal(res.status, 500);
    assert.match(res.text, /jpeg/);
  });

  it('POST /edit/work/:id 更新 tags/vas/circle', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'MetaEdit', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/edit/work/' + seeded.workId, 'POST', {
      title: 'MetaEdited',
      tags: [{ id: 0, name: 'custom-tag' }],
      vas: [{ id: 0, name: 'custom-va' }],
      circle: { id: 0, name: 'custom-circle' },
    });
    assert.equal(res.status, 200);

    const detail = await getJson(app.baseUrl + '/api/work/' + seeded.workId);
    const body = detail.body as {
      title?: string;
      tags?: Array<{ name: string }>;
      vas?: Array<{ name: string }>;
      circle?: { name?: string };
    };
    assert.equal(body.title, 'MetaEdited');
    assert.ok((body.tags || []).some((t) => t.name === 'custom-tag'), '应包含自定义标签');
    assert.ok((body.vas || []).some((v) => v.name === 'custom-va'), '应包含自定义声优');
    assert.equal(body.circle?.name, 'custom-circle');
  });

  it('POST /edit/work/:id 一次保存 static + dynamic 字段', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'StaticDynamicOld', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/edit/work/' + seeded.workId, 'POST', {
      title: 'StaticDynamicNew',
      release: '2026-12-31',
      nsfw: true,
      dl_count: 12,
      price: 345,
      review_count: 6,
      rate_count: 7,
      rate_average_2dp: 4.8,
      rate_count_detail: [{ review_point: 5, count: 7 }],
      rank: [{ term: 'week', category: 'all', rank: 2 }],
      original_work_id: 999,
      tags: [],
      vas: [{ id: 0, name: 'dynamic-va' }],
      circle: { id: 0, name: 'dynamic-circle' },
    });
    assert.equal(res.status, 200);

    const detail = await getJson(app.baseUrl + '/api/work/' + seeded.workId);
    const body = detail.body as {
      title?: string;
      release?: string;
      nsfw?: boolean;
      dl_count?: number;
      price?: number;
      review_count?: number;
      rate_count?: number;
      rate_average_2dp?: number;
      rate_count_detail?: unknown[];
      rank?: unknown[];
      original_work_id?: number;
      circle?: { name?: string };
      vas?: Array<{ name: string }>;
    };
    assert.equal(body.title, 'StaticDynamicNew');
    assert.equal(body.release, '2026-12-31');
    assert.equal(body.nsfw, true);
    assert.equal(Number(body.dl_count), 12);
    assert.equal(Number(body.price), 345);
    assert.equal(Number(body.review_count), 6);
    assert.equal(Number(body.rate_count), 7);
    assert.equal(Number(body.rate_average_2dp), 4.8);
    assert.deepEqual(body.rate_count_detail, [{ review_point: 5, count: 7 }]);
    assert.deepEqual(body.rank, [{ term: 'week', category: 'all', rank: 2 }]);
    assert.equal(Number(body.original_work_id), 999);
    assert.equal(body.circle?.name, 'dynamic-circle');
    assert.ok((body.vas || []).some((v) => v.name === 'dynamic-va'));

    const row = await knex('t_work').select('is_custom_meta').where('id', '=', seeded.workId).first();
    assert.equal(Number(row.is_custom_meta), 1, '手动编辑应标记为自定义元数据');
  });

  it('GET /edit/work/:id/dlsite 返回只读预览，不写库', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'PreviewOld', duration: 2 });
    const original = dlsiteNew.newScrapeWorkMetadataFromDLsite;
    (dlsiteNew as unknown as { newScrapeWorkMetadataFromDLsite: unknown }).newScrapeWorkMetadataFromDLsite = async () => ({
      title: 'RemoteTitle',
      circle: { id: 123, name: 'RemoteCircle' },
      tags: [{ id: 1, name: 'RemoteTag' }],
      vas: [{ id: 'remote-va', name: 'RemoteVA' }],
      release: '2026-01-02',
      nsfw: true,
      dl_count: '55',
      price: 300,
      review_count: 4,
      rate_count: 9,
      rate_average_2dp: 4.6,
      rate_count_detail: [{ review_point: 5, count: 9 }],
      rank: [{ term: 'day', category: 'all', rank: 3 }],
      original_work_id: 42,
      translation_lang: 'CHI_HANT',
    });
    try {
      const res = await getJson(app.baseUrl + '/api/edit/work/' + seeded.workId + '/dlsite');
      assert.equal(res.status, 200);
      const body = res.body as Record<string, unknown>;
      assert.equal(body.title, 'RemoteTitle');
      assert.deepEqual(body.circle, { id: 123, name: 'RemoteCircle' });
      assert.deepEqual(body.tags, [{ id: 1, name: 'RemoteTag' }]);
      assert.deepEqual(body.vas, [{ id: 'remote-va', name: 'RemoteVA' }]);
      assert.equal(body.release, '2026-01-02');
      assert.equal(body.nsfw, true);
      assert.equal(body.dl_count, 55);
      assert.equal(body.price, 300);
      assert.equal(body.review_count, 4);
      assert.equal(body.rate_count, 9);
      assert.equal(body.rate_average_2dp, 4.6);
      assert.deepEqual(body.rate_count_detail, [{ review_point: 5, count: 9 }]);
      assert.deepEqual(body.rank, [{ term: 'day', category: 'all', rank: 3 }]);
      assert.equal(body.original_work_id, 42);
      assert.ok(body.fetchedAt);
    } finally {
      (dlsiteNew as unknown as { newScrapeWorkMetadataFromDLsite: unknown }).newScrapeWorkMetadataFromDLsite = original;
    }

    const detail = await getJson(app.baseUrl + '/api/work/' + seeded.workId);
    assert.equal((detail.body as { title?: string }).title, 'PreviewOld', '预览不应修改数据库');
  });

  it('GET /edit/work/:id/dlsite 抓取失败返回 500', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'PreviewErr', duration: 2 });
    const original = dlsiteNew.newScrapeWorkMetadataFromDLsite;
    (dlsiteNew as unknown as { newScrapeWorkMetadataFromDLsite: unknown }).newScrapeWorkMetadataFromDLsite = async () => {
      throw new Error('preview boom');
    };
    try {
      const res = await getJson(app.baseUrl + '/api/edit/work/' + seeded.workId + '/dlsite');
      assert.equal(res.status, 500);
      assert.match(res.text, /拉取 DLsite 元数据失败/);
    } finally {
      (dlsiteNew as unknown as { newScrapeWorkMetadataFromDLsite: unknown }).newScrapeWorkMetadataFromDLsite = original;
    }
  });

  it('POST /edit/img/:id jpeg 上传成功并在已有 using 封面时备份原图', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'ImgOk', duration: 2 });
    const usingPath = getCoverPath(seeded.workId, 'main', true);
    fs.mkdirSync(path.dirname(usingPath), { recursive: true });
    fs.writeFileSync(usingPath, 'old-cover');

    const form = new FormData();
    form.append('file', new Blob([Buffer.from('fake-jpeg')], { type: 'image/jpeg' }), 'a.jpg');
    const res = await request(app.baseUrl + '/api/edit/img/' + seeded.workId, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, true);
    assert.ok(fs.existsSync(getCoverPath(seeded.workId, 'main', false)), '应把原 using 封面备份为 origin');
  });

  it('POST /edit/recover/img/:id 有原始封面时恢复并删除 origin', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'RecoverOk', duration: 2 });
    const originPath = getCoverPath(seeded.workId, 'main', false);
    fs.mkdirSync(path.dirname(originPath), { recursive: true });
    fs.writeFileSync(originPath, 'origin-cover');

    const res = await jsonRequest(app.baseUrl + '/api/edit/recover/img/' + seeded.workId, 'POST', {});
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, true);
    assert.equal(fs.existsSync(originPath), false, 'origin 应被删除');
  });

  it('POST /edit/work/:id 内部异常返回 500', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'EditErr', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/edit/work/' + seeded.workId, 'POST', { tags: 123 });
    assert.equal(res.status, 500);
  });

  it('POST /edit/recover/img/:id 无原始封面时返回 success:false', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'RecoverCover', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/edit/recover/img/' + seeded.workId, 'POST', {});
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, false);
  });
});
