import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, request } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { knex } from '../../src/database/db';
import { config } from '../../src/config';
import fs from 'fs';
import path from 'path';

const ffmpegAvailable = hasFfmpeg();

describe('metadata 边界分支', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('未知作品详情/workInfo 走错误中间件返回 500（当前实现）', async () => {
    const work = await getJson(app.baseUrl + '/api/work/999999');
    assert.equal(work.status, 500);

    const byCode = await getJson(app.baseUrl + '/api/workInfo/RJ999999');
    assert.equal(byCode.status, 500);
  });

  it('circle works 支持 order/sort/pagination', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'OrderWork', duration: 2 });
    const res = await getJson(app.baseUrl + '/api/circles/' + seeded.circleId + '/works?order=id&sort=asc&page=1');
    assert.equal(res.status, 200);
    const body = res.body as { works?: unknown[]; pagination?: { currentPage?: number; totalCount?: number } };
    assert.equal(body.pagination?.currentPage, 1);
    assert.ok((body.pagination?.totalCount || 0) >= 1);
  });

  it('高级搜索 keyword 非法 JSON 时 500', async () => {
    const res = await getJson(app.baseUrl + '/api/search?isAdvance=1&keyword=not-json');
    assert.equal(res.status, 500);
  });

  it('POST /work/scan 未知作品 500', async () => {
    const res = await postJson(app.baseUrl + '/api/work/scan/999999');
    assert.equal(res.status, 500);
  });

  it('GET /circles、/tags、/vas 聚合列表与未知 tag 404', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'LabelWork', duration: 2 });
    for (const field of ['circles', 'tags', 'vas']) {
      const list = await getJson(app.baseUrl + '/api/' + field + '/');
      assert.equal(list.status, 200, field + ' 列表应 200');
      assert.ok(Array.isArray(list.body), field + ' 应返回数组');
    }

    const tag = await getJson(app.baseUrl + '/api/tags/999999');
    assert.equal(tag.status, 404);
    assert.ok(seeded.workId > 0);
  });

  it('关键词为 RJ 编号或纯数字时进入编号搜索分支', async () => {
    const withPrefix = await getJson(app.baseUrl + '/api/search?keyword=RJ123456');
    assert.equal(withPrefix.status, 200);
    assert.ok(Array.isArray((withPrefix.body as { works?: unknown[] }).works));

    const numeric = await getJson(app.baseUrl + '/api/search?keyword=123456');
    assert.equal(numeric.status, 200);
    assert.ok(Array.isArray((numeric.body as { works?: unknown[] }).works));
  });

  it('列表接口 order=random 分支', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'RandomWork', duration: 2 });
    assert.equal((await getJson(app.baseUrl + '/api/works?order=random')).status, 200);
    assert.equal((await getJson(app.baseUrl + '/api/search?keyword=RandomWork&order=random')).status, 200);
    assert.equal((await getJson(app.baseUrl + '/api/circles/' + seeded.circleId + '/works?order=random')).status, 200);
  });

  it('GET /cover 无封面时回退失败走错误处理', async () => {
    const res = await getJson(app.baseUrl + '/api/cover/999999');
    assert.equal(res.status, 500);
  });

  it('缺失媒体库的作品：tracks / work-scan / fix-gbk 均 500', async () => {
    const orphan = await seedWorkWithTrack({
      workDir: 'mx-orphan-' + Date.now().toString(36),
      relPath: 'x.wav',
      ext: '.wav',
      duration: 1,
      title: 'OrphanRoot',
      rootFolder: 'missing-root',
    });
    assert.equal((await getJson(app.baseUrl + '/api/tracks/' + orphan.workId)).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/work/scan/' + orphan.workId)).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/work/fix/gbk/' + orphan.workId)).status, 500);
  });

  it('GET /tracks 清理历史 memo，并对缺时长作品入队扫描', async () => {
    const fx = createSineWav(2);
    const a = await seedWorkWithTrack({ ...fx, title: 'LegacyMemo', duration: 2 });
    await knex('t_work').where('id', '=', a.workId).update({
      memo: JSON.stringify({ duration: { 'track.wav': 2 }, mtime: { 'track.wav': 0 } }),
    });
    await knex('t_track').where({ work_id: a.workId, seq: 0 }).update({ duration: null, mtime: 0 });
    assert.equal((await getJson(app.baseUrl + '/api/tracks/' + a.workId)).status, 200);
    const cleaned = JSON.parse((await knex('t_work').where('id', '=', a.workId).first()).memo) as { duration?: unknown };
    assert.equal(cleaned.duration, undefined, '历史 duration 应被清理');

    const b = await seedWorkWithTrack({ ...createSineWav(2), title: 'MissingDuration', duration: 2 });
    await knex('t_track').where({ work_id: b.workId, seq: 0 }).update({ duration: null, mtime: 0 });
    assert.equal((await getJson(app.baseUrl + '/api/tracks/' + b.workId)).status, 200);
  });

  it('DELETE /work/:id 未知 404；deleteFiles=true 删除本地目录', async () => {
    assert.equal((await request(app.baseUrl + '/api/work/999999', { method: 'DELETE' })).status, 404);

    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'DeleteFiles', duration: 2 });
    const res = await request(app.baseUrl + '/api/work/' + seeded.workId + '?deleteFiles=true', { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(fs.existsSync(path.dirname(fx.absPath)), false, '本地作品目录应被删除');
  });

  it('POST /work/:id/cover：未知作品 500；自定义作品 skipped 200', async () => {
    assert.equal((await postJson(app.baseUrl + '/api/work/999999/cover')).status, 500);

    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'CustomCover', duration: 2 });
    await knex('t_work').where('id', '=', seeded.workId).update({ is_custom_meta: 1 });
    const res = await postJson(app.baseUrl + '/api/work/' + seeded.workId + '/cover');
    assert.equal(res.status, 200);
    assert.equal((res.body as { result?: string }).result, 'skipped');
  });

  it('作品目录缺失时 tracks / fix-gbk 走 catch 500', async () => {
    const ghost = await seedWorkWithTrack({
      workDir: 'ghost-' + Date.now().toString(36),
      relPath: 'a.wav',
      ext: '.wav',
      duration: 1,
      title: 'GhostDir',
    });
    assert.equal((await getJson(app.baseUrl + '/api/tracks/' + ghost.workId)).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/work/fix/gbk/' + ghost.workId)).status, 500);
  });

  it('GET /work/:id/fileinfo 未知 404；trackinfo 处理 waveform 存在/缺失', async () => {
    assert.equal((await getJson(app.baseUrl + '/api/work/999999/fileinfo')).status, 404);

    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'WaveInfo', duration: 2 });
    const rel = 'wf-' + Date.now().toString(36) + '/0.kwav';
    const abs = path.join(config.audioCacheFolderDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'x');
    await knex('t_track').where({ work_id: seeded.workId, seq: 0 }).update({ waveform_path: rel });
    const exists = await getJson(app.baseUrl + '/api/work/' + seeded.workId + '/trackinfo');
    assert.equal(exists.status, 200);
    assert.equal((exists.body as { tracks: Array<{ waveformFile: { exists: boolean } | null }> }).tracks[0].waveformFile?.exists, true);

    await knex('t_track').where({ work_id: seeded.workId, seq: 0 }).update({ waveform_path: rel + '.missing' });
    const missing = await getJson(app.baseUrl + '/api/work/' + seeded.workId + '/trackinfo');
    assert.equal((missing.body as { tracks: Array<{ waveformFile: { exists: boolean } | null }> }).tracks[0].waveformFile?.exists, false);
  });
});
