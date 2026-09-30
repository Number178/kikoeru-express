import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, request } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { idNumberToCode } from '../../src/filesystem/idConverter';

const ffmpegAvailable = hasFfmpeg();

describe('metadata 核心域', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('GET /works 列表与 total_duration 排序', async () => {
    const workA = await seedWorkWithTrack({ ...createSineWav(2), title: 'AlphaWork', duration: 10 });
    const workB = await seedWorkWithTrack({ ...createSineWav(2), title: 'BetaWork', duration: 5 });

    const list = await getJson(app.baseUrl + '/api/works');
    assert.equal(list.status, 200);
    const listBody = list.body as { works: Array<{ id: number }>; pagination: { totalCount: number } };
    assert.ok(listBody.pagination.totalCount >= 2);

    const ordered = await getJson(app.baseUrl + '/api/works?order=total_duration&sort=desc');
    assert.equal(ordered.status, 200);
    const works = (ordered.body as { works: Array<{ id: number; memo: { totalDuration: number } }> }).works;
    const idxA = works.findIndex((w) => w.id === workA.workId);
    const idxB = works.findIndex((w) => w.id === workB.workId);
    assert.ok(idxA >= 0 && idxB >= 0, '两个作品都应在列表里');
    assert.ok(idxA < idxB, 'total_duration 降序时 A(10) 应在 B(5) 之前');
    assert.equal(works[idxA].memo.totalDuration, 10);
    assert.equal(works[idxB].memo.totalDuration, 5);
  });

  it('GET /search 关键词命中', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'SearchableUniqueTitle', duration: 3 });
    const res = await getJson(app.baseUrl + '/api/search?keyword=SearchableUniqueTitle');
    assert.equal(res.status, 200);
    const body = res.body as { works: Array<{ id: number }>; pagination: { totalCount: number } };
    assert.equal(body.pagination.totalCount, 1);
    assert.equal(body.works[0].id, seeded.workId);
  });

  it('GET /work/:id 与 /workInfo/:code 详情', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'DetailWork', duration: 4 });
    const detail = await getJson(app.baseUrl + '/api/work/' + seeded.workId);
    assert.equal(detail.status, 200);
    assert.equal((detail.body as { title?: string }).title, 'DetailWork');

    const code = idNumberToCode(seeded.workId);
    const byCode = await getJson(app.baseUrl + '/api/workInfo/' + code);
    assert.equal(byCode.status, 200);
    assert.equal((byCode.body as { id?: number }).id, seeded.workId);
  });

  it('GET /tracks/:id 返回文件树，含 fixture', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'TracksWork', duration: 2 });
    const res = await getJson(app.baseUrl + '/api/tracks/' + seeded.workId);
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body));
    assert.ok(JSON.stringify(res.body).includes(fx.relPath));
  });

  it('GET /work/:id/fileinfo 与 /work/:id/trackinfo', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'InfoWork', duration: 2 });

    const fileinfo = await getJson(app.baseUrl + '/api/work/' + seeded.workId + '/fileinfo');
    assert.equal(fileinfo.status, 200);
    const fi = fileinfo.body as { dir: string; writable: boolean; rootFolder: { name: string } | null };
    assert.equal(fi.dir, fx.workDir);
    assert.equal(fi.writable, true);
    assert.equal(fi.rootFolder?.name, 'test');

    const trackinfo = await getJson(app.baseUrl + '/api/work/' + seeded.workId + '/trackinfo');
    assert.equal(trackinfo.status, 200);
    const ti = trackinfo.body as {
      work: { id: number };
      tracks: Array<{ relPath: string; seq: number }>;
      summary: { audio: number };
    };
    assert.equal(ti.work.id, seeded.workId);
    assert.ok(ti.tracks.some((t) => t.relPath === fx.relPath));
    assert.ok(ti.summary.audio >= 1);
  });

  it('未知作品 404；删除后 trackinfo 404', async () => {
    const missing = await getJson(app.baseUrl + '/api/work/999999/trackinfo');
    assert.equal(missing.status, 404);

    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'ToDelete', duration: 2 });
    const del = await request(app.baseUrl + '/api/work/' + seeded.workId, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((del.body as { success?: boolean }).success, true);

    const after = await getJson(app.baseUrl + '/api/work/' + seeded.workId + '/trackinfo');
    assert.equal(after.status, 404);
  });
});
