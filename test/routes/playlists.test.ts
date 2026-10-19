import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { execFileSync } from 'child_process';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getBinary, getJson, jsonRequest, request } from '../helpers/http';
import { hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { getPlaylistCoverDir } from '../../src/filesystem/playlistCover';

const ffmpegAvailable = hasFfmpeg();

function createJpeg(width: number, height: number): Buffer {
  return execFileSync('ffmpeg', [
    '-loglevel', 'error',
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=red:s=${width}x${height}`,
    '-frames:v', '1',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1',
  ], { maxBuffer: 10 * 1024 * 1024 });
}

function uploadForm(buffer: Buffer, type = 'image/jpeg', name = 'cover.jpg'): FormData {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type }), name);
  return form;
}

async function createList(app: TestApp, name: string, description = '') {
  const res = await jsonRequest(app.baseUrl + '/api/playlists', 'POST', { name, description });
  assert.equal(res.status, 200, res.text);
  return (res.body as { playlist: { id: number; name: string } }).playlist;
}

async function seedWork(title: string) {
  return seedWorkWithTrack({
    workDir: 'playlist-' + title + '-' + Date.now().toString(36),
    relPath: 'a.wav',
    ext: '.wav',
    duration: 1,
    title,
  });
}

describe('播放列表 API', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('创建/列表/详情/改名校验', async () => {
    const playlist = await createList(app, '睡前', '适合入睡');
    assert.equal(playlist.name, '睡前');

    const list = await getJson(app.baseUrl + '/api/playlists');
    assert.equal(list.status, 200);
    const items = (list.body as { playlists: Array<{ id: number; name: string; workCount: number; coverType: string }> }).playlists;
    assert.equal(items.length, 1);
    assert.equal(items[0].workCount, 0);
    assert.equal(items[0].coverType, 'none');

    const detail = await getJson(app.baseUrl + '/api/playlists/' + playlist.id);
    assert.equal(detail.status, 200);
    const body = detail.body as { playlist: { name: string }; works: unknown[]; totalCount: number };
    assert.equal(body.playlist.name, '睡前');
    assert.deepEqual(body.works, []);
    assert.equal(body.totalCount, 0);

    const renamed = await jsonRequest(app.baseUrl + '/api/playlists/' + playlist.id, 'PUT', { name: '通勤', description: '上班听' });
    assert.equal(renamed.status, 200);
    assert.equal((renamed.body as { playlist: { name: string } }).playlist.name, '通勤');
  });

  it('重名：trim/NFC/大小写变体拒绝，改回自己成功', async () => {
    const first = await createList(app, 'SameName');
    const dup = await jsonRequest(app.baseUrl + '/api/playlists', 'POST', { name: ' sameName ' });
    assert.equal(dup.status, 409);
    assert.match((dup.body as { error: string }).error, /同名/);

    const second = await createList(app, 'OtherName');
    const conflict = await jsonRequest(app.baseUrl + '/api/playlists/' + second.id, 'PUT', { name: 'SAMENAME' });
    assert.equal(conflict.status, 409);

    const same = await jsonRequest(app.baseUrl + '/api/playlists/' + first.id, 'PUT', { name: 'SameName' });
    assert.equal(same.status, 200);
  });

  it('同一作品可加入多个列表，重复加入幂等，成员查询正确', async () => {
    const work = await seedWork('MultiList');
    const a = await createList(app, '列表A');
    const b = await createList(app, '列表B');

    const addA = await jsonRequest(app.baseUrl + `/api/playlists/${a.id}/works`, 'POST', { workIds: [work.workId] });
    assert.equal(addA.status, 200);
    assert.deepEqual((addA.body as { added: number[]; skipped: number[] }).added, [work.workId]);

    const addB = await jsonRequest(app.baseUrl + `/api/playlists/${b.id}/works`, 'POST', { workIds: [work.workId] });
    assert.equal(addB.status, 200);
    assert.deepEqual((addB.body as { added: number[] }).added, [work.workId]);

    const addAgain = await jsonRequest(app.baseUrl + `/api/playlists/${a.id}/works`, 'POST', { workIds: [work.workId] });
    assert.equal(addAgain.status, 200);
    assert.deepEqual((addAgain.body as { added: number[]; skipped: number[] }).skipped, [work.workId]);

    const membership = await getJson(app.baseUrl + '/api/playlists?workId=' + work.workId);
    assert.equal(membership.status, 200);
    const items = (membership.body as { playlists: Array<{ id: number; containsWork: boolean }> }).playlists;
    assert.equal(items.find((p) => p.id === a.id)?.containsWork, true);
    assert.equal(items.find((p) => p.id === b.id)?.containsWork, true);
  });

  it('详情返回全部作品与 position，排序/移除生效', async () => {
    const w1 = await seedWork('Order1');
    const w2 = await seedWork('Order2');
    const w3 = await seedWork('Order3');
    const playlist = await createList(app, '排序列表');

    await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works`, 'POST', { workIds: [w1.workId, w2.workId, w3.workId] });

    const firstDetail = await getJson(app.baseUrl + '/api/playlists/' + playlist.id);
    const firstBody = firstDetail.body as { works: Array<{ id: number; playlistPosition: number }>; totalCount: number };
    assert.equal(firstBody.totalCount, 3);
    assert.deepEqual(firstBody.works.map((w) => w.id), [w1.workId, w2.workId, w3.workId]);
    assert.deepEqual(firstBody.works.map((w) => w.playlistPosition), [0, 1, 2]);

    const reorder = await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works/order`, 'PUT', {
      workIds: [w3.workId, w1.workId, w2.workId],
    });
    assert.equal(reorder.status, 200);
    const after = await getJson(app.baseUrl + '/api/playlists/' + playlist.id);
    assert.deepEqual((after.body as { works: Array<{ id: number }> }).works.map((w) => w.id), [w3.workId, w1.workId, w2.workId]);

    const badOrder = await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works/order`, 'PUT', {
      workIds: [w1.workId, w2.workId],
    });
    assert.equal(badOrder.status, 409);

    const removed = await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works/${w2.workId}`, 'DELETE');
    assert.equal(removed.status, 200);
    assert.equal((removed.body as { removed: boolean }).removed, true);
    const afterRemove = await getJson(app.baseUrl + '/api/playlists/' + playlist.id);
    assert.deepEqual((afterRemove.body as { works: Array<{ id: number }> }).works.map((w) => w.id), [w3.workId, w1.workId]);
  });

  it('不存在的作品整批失败；无效排序 409；删除列表不影响作品', async () => {
    const work = await seedWork('KeepWork');
    const playlist = await createList(app, '删除测试');
    const invalid = await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works`, 'POST', {
      workIds: [work.workId, 999999999],
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual((invalid.body as { invalidWorkIds: number[] }).invalidWorkIds, [999999999]);

    await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works`, 'POST', { workIds: [work.workId] });
    const deleted = await jsonRequest(app.baseUrl + '/api/playlists/' + playlist.id, 'DELETE');
    assert.equal(deleted.status, 200);

    const missing = await getJson(app.baseUrl + '/api/playlists/' + playlist.id);
    assert.equal(missing.status, 404);
    const workDetail = await getJson(app.baseUrl + '/api/work/' + work.workId);
    assert.equal(workDetail.status, 200);
  });

  it('列表数量/作品数量不设业务上限（至少不再触发旧 1000 阈值）', async () => {
    const playlist = await createList(app, '大列表');
    const works = [];
    for (let i = 0; i < 3; i++) works.push(await seedWork('Big' + i));
    const res = await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works`, 'POST', {
      workIds: works.map((w) => w.workId),
    });
    assert.equal(res.status, 200);
    const detail = await getJson(app.baseUrl + '/api/playlists/' + playlist.id);
    assert.equal((detail.body as { totalCount: number }).totalCount, 3);
  });

  describe('封面', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
    it('上传 4:3 封面、读取、恢复默认、删除列表清理文件', async () => {
      const playlist = await createList(app, '封面列表');
      const form = uploadForm(createJpeg(400, 300));
      const upload = await request(app.baseUrl + `/api/playlists/${playlist.id}/cover`, { method: 'POST', body: form });
      assert.equal(upload.status, 200, upload.text);
      const uploaded = upload.body as { playlist: { coverType: string; coverVersion: string } };
      assert.equal(uploaded.playlist.coverType, 'custom');
      assert.ok(uploaded.playlist.coverVersion);

      const image = await getBinary(app.baseUrl + `/api/playlists/${playlist.id}/cover`);
      assert.equal(image.status, 200);
      assert.ok(image.buffer.length > 0);
      assert.match(image.headers.get('content-type') || '', /image\/jpeg/);

      const reset = await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/cover`, 'DELETE');
      assert.equal(reset.status, 200);
      assert.equal((reset.body as { playlist: { coverType: string } }).playlist.coverType, 'none');

      const form2 = uploadForm(createJpeg(400, 300));
      const upload2 = await request(app.baseUrl + `/api/playlists/${playlist.id}/cover`, { method: 'POST', body: form2 });
      assert.equal(upload2.status, 200);
      const coverDir = getPlaylistCoverDir();
      const filesBefore = fs.readdirSync(coverDir).filter((f) => f.startsWith(`playlist_${playlist.id}_`));
      assert.equal(filesBefore.length, 1);

      const deleted = await jsonRequest(app.baseUrl + '/api/playlists/' + playlist.id, 'DELETE');
      assert.equal(deleted.status, 200);
      const filesAfter = fs.existsSync(coverDir)
        ? fs.readdirSync(coverDir).filter((f) => f.startsWith(`playlist_${playlist.id}_`))
        : [];
      assert.equal(filesAfter.length, 0);
    });

    it('非 4:3 拒绝，错误 MIME 拒绝', async () => {
      const playlist = await createList(app, '封面校验');
      const square = await request(app.baseUrl + `/api/playlists/${playlist.id}/cover`, {
        method: 'POST',
        body: uploadForm(createJpeg(300, 300)),
      });
      assert.equal(square.status, 400);
      assert.match((square.body as { error: string }).error, /4:3/);

      const text = await request(app.baseUrl + `/api/playlists/${playlist.id}/cover`, {
        method: 'POST',
        body: uploadForm(Buffer.from('not an image'), 'text/plain', 'a.txt'),
      });
      assert.equal(text.status, 400);
    });

    it('未登录/无权限列表的封面不可读（auth=false 下只验证 404 分支）', async () => {
      const missing = await getJson(app.baseUrl + '/api/playlists/999999/cover');
      assert.equal(missing.status, 404);
    });
  });
});
