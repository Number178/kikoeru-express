/**
 * 搜索统一：
 * - isAdvance=1 + FUZZY 条件在服务端自动识别纯数字/番号，并按 original_work_id 聚合关联版本
 * - isAdvance=0 旧客户端的裸关键字也转换成条件并走同一引擎，结果同样聚合关联版本
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { knex, isCodeLikeFuzzySearch } from '../../src/database/db';
import { idNumberToCode } from '../../src/filesystem/idConverter';

const ffmpegAvailable = hasFfmpeg();

interface Family {
  originalId: number;
  translationId: number;
  circleId: number;
  code: string;
}

async function seedFamily(): Promise<Family> {
  const original = await seedWorkWithTrack({ ...createSineWav(1), title: 'UnifiedOriginal', duration: 1 });
  await knex('t_work').where('id', '=', original.workId).update({ original_work_id: original.workId });

  const translationId = original.workId + 1000000;
  await knex('t_work').insert({
    id: translationId,
    root_folder: 'test',
    dir: 'unified-translation-' + translationId,
    title: 'UnifiedTranslation',
    circle_id: original.circleId,
    lyric_status: '',
    original_work_id: original.workId,
    track_max_seq: 0,
  });

  return {
    originalId: original.workId,
    translationId,
    circleId: original.circleId,
    code: idNumberToCode(original.workId),
  };
}

function searchUrl(baseUrl: string, conditions: unknown[]): string {
  return baseUrl + '/api/search?isAdvance=1&keyword=' + encodeURIComponent(JSON.stringify(conditions));
}

function workIds(body: unknown): number[] {
  const works = (body as { works?: Array<{ id: number | string }> }).works || [];
  return works.map((work) => Number(work.id));
}

describe('搜索统一：fuzzy 番号识别与聚合', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('isCodeLikeFuzzySearch 识别 6–8 位数字与 RJ/BJ/VJ/CC 番号', () => {
    for (const value of ['123456', '1053742', '12345678', 'RJ123456', 'rj1234567', 'BJ000001', 'VJ015640', 'CC000101']) {
      assert.equal(isCodeLikeFuzzySearch(value), true, value);
    }
    for (const value of ['12345', '123456789', 'RJ12345', 'abc', 'RJ123456 中文']) {
      assert.equal(isCodeLikeFuzzySearch(value), false, value);
    }
  });

  it('isAdvance=1 fuzzy 番号自动转 CODE 并聚合关联版本', async () => {
    const family = await seedFamily();
    const res = await getJson(searchUrl(app.baseUrl, [{ t: 1, d: family.code }]));
    assert.equal(res.status, 200);
    const ids = workIds(res.body);
    assert.ok(ids.includes(family.originalId), '应包含原始作品');
    assert.ok(ids.includes(family.translationId), '应包含关联翻译版本');
  });

  it('isAdvance=1 多条件时 fuzzy 番号不退化', async () => {
    const family = await seedFamily();
    const res = await getJson(searchUrl(app.baseUrl, [
      { t: 1, d: family.code },
      { t: 1, d: 'UnifiedOriginal' },
    ]));
    assert.equal(res.status, 200);
    assert.equal((res.body as { pagination: { totalCount: number } }).pagination.totalCount, 0,
      '番号 fuzzy 只应在单条件时退化成 CODE；多条件时它应保持 fuzzy，不命中任何作品');
    const ids = workIds(res.body);
    assert.ok(!ids.includes(family.originalId));
    assert.ok(!ids.includes(family.translationId));
  });

  it('isAdvance=1 fuzzy 纯数字自动转 CODE 并聚合', async () => {
    const family = await seedFamily();
    const res = await getJson(searchUrl(app.baseUrl, [{ t: 1, d: String(family.originalId) }]));
    assert.equal(res.status, 200);
    const ids = workIds(res.body);
    assert.ok(ids.includes(family.originalId));
    assert.ok(ids.includes(family.translationId));
  });

  it('isAdvance=1 fuzzy 标题搜索同样聚合关联版本', async () => {
    const family = await seedFamily();
    const res = await getJson(searchUrl(app.baseUrl, [{ t: 1, d: 'UnifiedOriginal' }]));
    assert.equal(res.status, 200);
    const ids = workIds(res.body);
    assert.ok(ids.includes(family.originalId));
    assert.ok(ids.includes(family.translationId));
  });

  it('isAdvance=1 fuzzy 混合文本不会被强制当成番号', async () => {
    const family = await seedFamily();
    const res = await getJson(searchUrl(app.baseUrl, [{ t: 1, d: family.code + ' 不存在' }]));
    assert.equal(res.status, 200);
    const ids = workIds(res.body);
    assert.ok(!ids.includes(family.originalId), '混合文本应按 fuzzy 搜索而不是番号');
    assert.ok(!ids.includes(family.translationId));
  });

  it('isAdvance=0 旧客户端也返回关联版本', async () => {
    const family = await seedFamily();
    const res = await getJson(app.baseUrl + '/api/search?keyword=' + encodeURIComponent(family.code));
    assert.equal(res.status, 200);
    const ids = workIds(res.body);
    assert.ok(ids.includes(family.originalId));
    assert.ok(ids.includes(family.translationId), '旧客户端也应按 original_work_id 聚合');
  });

  it('旧 tag/va/circle works 接口也返回关联版本', async () => {
    const family = await seedFamily();

    const [tagId] = await knex('t_tag').insert({ name: 'unified-tag-' + family.translationId });
    await knex('r_tag_work').insert({ tag_id: tagId, work_id: family.translationId });
    const tagRes = await getJson(app.baseUrl + '/api/tags/' + tagId + '/works');
    assert.equal(tagRes.status, 200);
    const tagIds = workIds(tagRes.body);
    assert.ok(tagIds.includes(family.originalId), 'tag 只打在翻译版上时也应带出原版');
    assert.ok(tagIds.includes(family.translationId));

    const vaId = 'unified-va-' + family.translationId;
    await knex('t_va').insert({ id: vaId, name: 'unified-va-name-' + family.translationId });
    await knex('r_va_work').insert({ va_id: vaId, work_id: family.translationId });
    const vaRes = await getJson(app.baseUrl + '/api/vas/' + vaId + '/works');
    assert.equal(vaRes.status, 200);
    const vaIds = workIds(vaRes.body);
    assert.ok(vaIds.includes(family.originalId), 'va 只打在翻译版上时也应带出原版');
    assert.ok(vaIds.includes(family.translationId));

    const circleRes = await getJson(app.baseUrl + '/api/circles/' + family.circleId + '/works');
    assert.equal(circleRes.status, 200);
    const circleIds = workIds(circleRes.body);
    assert.ok(circleIds.includes(family.originalId));
    assert.ok(circleIds.includes(family.translationId));
  });
});
