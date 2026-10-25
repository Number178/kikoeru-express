import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { seedWorkWithTrack } from '../helpers/db';
import { knex } from '../../src/database/db';

const TEST_STATE = {
  queue: [{ type: 'audio', title: 'track', hash: 'track', duration: 100 }],
  index: 0,
  seconds: 12.3,
};

async function seedWork(title: string) {
  return seedWorkWithTrack({
    workDir: 'history-state-' + title + '-' + Date.now().toString(36),
    relPath: 'a.wav',
    ext: '.wav',
    duration: 1,
    title,
  });
}

async function createList(app: TestApp, name: string) {
  const res = await jsonRequest(app.baseUrl + '/api/playlists', 'POST', { name });
  assert.equal(res.status, 200, res.text);
  return (res.body as { playlist: { id: number } }).playlist;
}

describe('播放历史 state 在播放列表 / 进度接口中返回', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('播放列表详情返回当前用户的 state', async () => {
    const work = await seedWork('PlaylistState');
    const playlist = await createList(app, '历史状态播放列表');
    const add = await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works`, 'POST', {
      workIds: [work.workId],
    });
    assert.equal(add.status, 200, add.text);

    const history = await jsonRequest(app.baseUrl + '/api/histroy', 'PUT', {
      work_id: work.workId,
      state: TEST_STATE,
    });
    assert.equal(history.status, 200, history.text);

    const detail = await getJson(app.baseUrl + '/api/playlists/' + playlist.id);
    assert.equal(detail.status, 200, detail.text);
    const row = (detail.body as {
      works: Array<{ id: number; state: typeof TEST_STATE | null }>;
    }).works.find((item) => item.id === work.workId);
    assert.ok(row, '应返回播放列表中的测试作品');
    assert.equal(row.state?.seconds, 12.3);
    assert.equal(row.state?.queue.length, 1);
  });

  it('想听等进度列表返回当前用户的 state', async () => {
    const work = await seedWork('ReviewState');
    await knex('t_review').insert({
      user_name: 'admin',
      work_id: work.workId,
      rating: 5,
      progress: 'marked',
    });

    const history = await jsonRequest(app.baseUrl + '/api/histroy', 'PUT', {
      work_id: work.workId,
      state: TEST_STATE,
    });
    assert.equal(history.status, 200, history.text);

    const res = await getJson(app.baseUrl + '/api/review?filter=marked');
    assert.equal(res.status, 200, res.text);
    const row = (res.body as {
      works: Array<{ id: number; state: typeof TEST_STATE | null }>;
    }).works.find((item) => item.id === work.workId);
    assert.ok(row, '应返回想听列表中的测试作品');
    assert.equal(row.state?.seconds, 12.3);
    assert.equal(row.state?.queue.length, 1);
  });

  it('没有播放历史时 state 为 null，且不伪造 play_updated_at', async () => {
    const work = await seedWork('NoHistoryState');
    const playlist = await createList(app, '历史状态无历史');
    await jsonRequest(app.baseUrl + `/api/playlists/${playlist.id}/works`, 'POST', {
      workIds: [work.workId],
    });

    const detail = await getJson(app.baseUrl + '/api/playlists/' + playlist.id);
    assert.equal(detail.status, 200, detail.text);
    const row = (detail.body as {
      works: Array<{ id: number; state: unknown; play_updated_at?: string | null }>;
    }).works.find((item) => item.id === work.workId);
    assert.ok(row, '应返回播放列表中的测试作品');
    assert.equal(row.state, null);
    assert.equal(row.play_updated_at ?? null, null);
  });
});
