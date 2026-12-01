/** 直接对 db 层的作品元数据写入/更新/自定义社团分配等函数做单元测试（覆盖 scanner 导入路径）。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as db from '../../src/database/db';
import { initDatabase } from '../../src/database/init';
import { getMinCustomNumber } from '../../src/filesystem/idConverter';

type WorkMetaArg = Parameters<typeof db.insertWorkMetadata>[0];
type PartialMetaArg = Parameters<typeof db.fillNewCustomMetaInfo>[0];

let seq = 0;
function baseId(): number {
  seq += 1;
  return 900000 + seq;
}

function makeMeta(overrides: Partial<WorkMetaArg> = {}): WorkMetaArg {
  const id = overrides.id ?? baseId();
  return {
    id,
    rootFolderName: 'test',
    dir: 'dbmeta-' + id,
    title: 'DBMeta-' + id,
    circle: { id, name: 'DBMetaCircle-' + id },
    nsfw: false,
    release: '2026-01-01',
    dl_count: 10,
    price: 100,
    review_count: 2,
    rate_count: 3,
    rate_average_2dp: 4.5,
    rate_count_detail: [{ score: 5, count: 1 }],
    rank: null,
    lyric_status: '',
    original_work_id: 0,
    tags: [{ id, name: 'DBMetaTag-' + id }],
    vas: [{ id: 'va-' + id, name: 'DBMetaVA-' + id }],
    ...overrides,
  };
}

describe('db 作品元数据写入', () => {
  before(async () => { await initDatabase(); });
  after(async () => { await db.knex.destroy(); });

  it('insertWorkMetadata 写入 circle/work/tag/va 及其关系', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);

    const work = await db.knex('t_work').where('id', '=', meta.id).first();
    assert.equal(work.title, meta.title);
    assert.equal(work.root_folder, 'test');
    assert.equal(work.circle_id, meta.circle.id);
    assert.equal(work.track_max_seq, -1);
    assert.equal(work.lyric_status, '');

    const circle = await db.knex('t_circle').where('id', '=', meta.circle.id).first();
    assert.equal(circle.name, meta.circle.name);

    const tagLink = await db.knex('r_tag_work').where('work_id', '=', meta.id).first();
    assert.equal(tagLink.tag_id, meta.tags[0].id);
    const vaLink = await db.knex('r_va_work').where('work_id', '=', meta.id).first();
    assert.equal(vaLink.va_id, meta.vas[0].id);
  });

  it('insertWorkMetadata 支持 rank / original_work_id / 对象型 rate_count_detail', async () => {
    const meta = makeMeta({ rank: { daily: 1 }, original_work_id: 12345, rate_count_detail: { a: 1 } });
    await db.insertWorkMetadata(meta);
    const work = await db.knex('t_work').where('id', '=', meta.id).first();
    assert.equal(work.rank, JSON.stringify({ daily: 1 }));
    assert.equal(work.original_work_id, 12345);
    assert.equal(work.rate_count_detail, JSON.stringify({ a: 1 }));
  });

  it('updateWorkMetadata 默认只更新动态字段', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);
    await db.updateWorkMetadata({ ...meta, dl_count: 99, title: 'ShouldNotChange', nsfw: true });
    const work = await db.knex('t_work').where('id', '=', meta.id).first();
    assert.equal(work.dl_count, 99);
    assert.equal(work.title, meta.title);
    assert.equal(Number(work.nsfw), 0);
  });

  it('updateWorkMetadata refreshAll/includeNSFW/purgeTags 全量刷新', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);
    const updated = {
      ...meta,
      title: 'RefreshedTitle',
      nsfw: true,
      release: '2026-02-02',
      circle: { id: meta.circle.id + 500000, name: 'RefreshedCircle' },
      tags: [{ id: meta.tags[0].id + 500000, name: 'RefreshedTag' }],
      vas: [{ id: meta.vas[0].id + '-refreshed', name: 'RefreshedVA' }],
    };
    await db.updateWorkMetadata(updated, { refreshAll: true, purgeTags: true, includeNSFW: true });

    const work = await db.knex('t_work').where('id', '=', meta.id).first();
    assert.equal(work.title, 'RefreshedTitle');
    assert.equal(Number(work.nsfw), 1);
    assert.equal(work.release, '2026-02-02');
    assert.equal(work.circle_id, updated.circle.id);
    assert.equal((await db.knex('t_circle').where('id', '=', updated.circle.id).first()).name, 'RefreshedCircle');
    assert.equal((await db.knex('t_tag').where('id', '=', updated.tags[0].id).first()).name, 'RefreshedTag');
    assert.equal((await db.knex('t_va').where('id', '=', updated.vas[0].id).first()).name, 'RefreshedVA');
    const tagLinks = await db.knex('r_tag_work').where('work_id', '=', meta.id);
    assert.equal(tagLinks.length, 1);
    assert.equal(tagLinks[0].tag_id, updated.tags[0].id);
    const vaLinks = await db.knex('r_va_work').where('work_id', '=', meta.id);
    assert.equal(vaLinks.length, 1);
    assert.equal(vaLinks[0].va_id, updated.vas[0].id);
  });

  it('updateWorkMetadata includeVA/includeTags 分支', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);
    await db.updateWorkMetadata(meta, { includeVA: true, includeTags: true, purgeTags: true });
    assert.equal((await db.knex('r_va_work').where('work_id', '=', meta.id)).length, 1);
    assert.equal((await db.knex('r_tag_work').where('work_id', '=', meta.id)).length, 1);
  });

  it('getLabels 返回 circle/tag/va 聚合列表', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);
    for (const field of ['circle', 'tag', 'va']) {
      const list = (await db.getLabels(field)) ?? [];
      assert.ok(Array.isArray(list), field + ' 应返回数组');
      assert.ok(list.some((row: { count: number | string }) => Number(row.count) >= 1), field + ' 应含计数');
    }
  });

  it('fillNewCustomMetaInfo 复用同名社团且保留合法作品 id', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);
    const target: PartialMetaArg = { id: meta.id, circle: { id: 0, name: meta.circle.name } };
    await db.fillNewCustomMetaInfo(target);
    assert.equal(target.circle?.id, meta.circle.id);
    assert.equal(target.id, meta.id);
  });

  it('fillNewCustomMetaInfo 为新社团分配负 id，并为自定义作品分配 id', async () => {
    const customMin = getMinCustomNumber();
    await db.insertWorkMetadata(makeMeta({ id: customMin }));
    const target: PartialMetaArg = { id: 0, circle: { id: 0, name: 'CustomCircle-' + customMin } };
    await db.fillNewCustomMetaInfo(target);
    assert.ok((target.circle?.id ?? 0) < 0, '自定义社团 id 应为负数');
    assert.equal(target.id, customMin + 1, '应在已有自定义作品 id 上递增');
  });

  it('resetUserPassword 命中/未命中用户', async () => {
    await db.createUser({ name: 'reset-user', password: 'not-password', group: 'user' });
    await db.resetUserPassword({ name: 'reset-user' });
    const row = await db.knex('t_user').where('name', '=', 'reset-user').first();
    assert.equal(row.password, 'password');
    await assert.rejects(() => db.resetUserPassword({ name: 'no-such-user' }), /用户名错误/);
  });

  it('setWorkMemo / getWorkMemo 读写与容错', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);
    await db.setWorkMemo(meta.id, { totalDuration: 12, audioFiles: [] });
    assert.deepEqual(await db.getWorkMemo(meta.id), { totalDuration: 12, audioFiles: [] });

    await db.knex('t_work').where('id', '=', meta.id).update({ memo: 'not-json' });
    assert.deepEqual(await db.getWorkMemo(meta.id), {});

    await db.knex('t_work').where('id', '=', meta.id).update({ memo: JSON.stringify([1, 2]) });
    assert.deepEqual(await db.getWorkMemo(meta.id), {});
  });

  it('updateWorkLocalLyricStatus / updateWorkAILyricStatus 状态迁移', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);

    assert.equal(await db.updateWorkLocalLyricStatus(true, '', meta.id), true);
    assert.equal(await db.updateWorkLocalLyricStatus(true, 'ai', meta.id), true);
    assert.equal(await db.updateWorkLocalLyricStatus(false, 'ai_local', meta.id), true);
    assert.equal(await db.updateWorkLocalLyricStatus(false, 'local', meta.id), true);
    assert.equal(await db.updateWorkLocalLyricStatus(true, 'local', meta.id), false);

    await db.knex('t_work').where('id', '=', meta.id).update({ lyric_status: '' });
    assert.equal(await db.updateWorkAILyricStatus(true, '', meta.id), true);
    assert.equal(await db.updateWorkAILyricStatus(true, 'local', meta.id), true);
    assert.equal(await db.updateWorkAILyricStatus(false, 'ai_local', meta.id), true);
    assert.equal(await db.updateWorkAILyricStatus(false, 'ai', meta.id), true);
    assert.equal(await db.updateWorkAILyricStatus(true, 'ai', meta.id), false);
  });

  it('updateWorkWritebackLyricStatus 与扫描合并更新保留其它标签', async () => {
    const meta = makeMeta();
    await db.insertWorkMetadata(meta);

    assert.equal(await db.updateWorkWritebackLyricStatus(true, '', meta.id), true);
    assert.equal(await db.updateWorkWritebackLyricStatus(true, 'ai', meta.id), true);
    assert.equal(await db.updateWorkWritebackLyricStatus(true, 'local', meta.id), true);
    assert.equal(await db.updateWorkWritebackLyricStatus(false, 'ai_local_writeback', meta.id), true);
    assert.equal(await db.updateWorkWritebackLyricStatus(false, 'ai_local', meta.id), false);

    await db.knex('t_work').where('id', '=', meta.id).update({ lyric_status: 'ai_writeback' });
    assert.equal(await db.updateWorkScanLyricStatus(meta.id, true, true), true);
    assert.equal((await db.knex('t_work').select('lyric_status').where('id', '=', meta.id).first()).lyric_status, 'ai_local_writeback');
    assert.equal(await db.updateWorkScanLyricStatus(meta.id, false, false), true);
    assert.equal((await db.knex('t_work').select('lyric_status').where('id', '=', meta.id).first()).lyric_status, 'ai');
  });
});
