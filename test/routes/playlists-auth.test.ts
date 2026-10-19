import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, request } from '../helpers/http';
import { seedWorkWithTrack } from '../helpers/db';
import { createUser } from '../../src/database/db';
import { md5 } from '../../src/auth/utils';

async function login(baseUrl: string, name: string, password: string): Promise<string> {
  const res = await postJson(baseUrl + '/api/auth/me', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  assert.equal(res.status, 200, res.text);
  return (res.body as { token: string }).token;
}

function headers(token: string) {
  return { headers: { authorization: 'Bearer ' + token } };
}

async function authJson(
  url: string,
  method: string,
  token: string,
  body?: unknown,
) {
  return request(url, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createList(baseUrl: string, token: string, name: string) {
  const res = await authJson(baseUrl + '/api/playlists', 'POST', token, { name });
  assert.equal(res.status, 200, res.text);
  return (res.body as { playlist: { id: number } }).playlist;
}

describe('播放列表：每用户私有（auth=true）', () => {
  let app: TestApp;
  let aliceToken: string;
  let bobToken: string;
  let adminToken: string;

  before(async () => {
    app = await startTestApp({ auth: true });
    await createUser({ name: 'alice', password: md5('alicepass'), group: 'user' });
    await createUser({ name: 'bobby', password: md5('bobpass'), group: 'user' });
    aliceToken = await login(app.baseUrl, 'alice', 'alicepass');
    bobToken = await login(app.baseUrl, 'bobby', 'bobpass');
    adminToken = await login(app.baseUrl, 'admin', 'admin');
  });
  after(async () => { await app.close(); });

  it('A 的列表不出现在 B 的列表里，A 不能访问 B 的列表', async () => {
    const alice = await createList(app.baseUrl, aliceToken, 'AliceList');
    const bob = await createList(app.baseUrl, bobToken, 'BobbyList');

    const aliceList = await getJson(app.baseUrl + '/api/playlists', headers(aliceToken));
    assert.deepEqual((aliceList.body as { playlists: Array<{ id: number }> }).playlists.map((p) => p.id), [alice.id]);

    const bobList = await getJson(app.baseUrl + '/api/playlists', headers(bobToken));
    assert.deepEqual((bobList.body as { playlists: Array<{ id: number }> }).playlists.map((p) => p.id), [bob.id]);

    const readOther = await getJson(app.baseUrl + '/api/playlists/' + bob.id, headers(aliceToken));
    assert.equal(readOther.status, 404);

    const renameOther = await authJson(app.baseUrl + '/api/playlists/' + bob.id, 'PUT', aliceToken, { name: 'Hacked' });
    assert.equal(renameOther.status, 404);

    const deleteOther = await authJson(app.baseUrl + '/api/playlists/' + bob.id, 'DELETE', aliceToken);
    assert.equal(deleteOther.status, 404);

    const adminRead = await getJson(app.baseUrl + '/api/playlists/' + alice.id, headers(adminToken));
    assert.equal(adminRead.status, 404, '管理员也不能跨用户读取');

    const adminList = await getJson(app.baseUrl + '/api/playlists', headers(adminToken));
    assert.deepEqual((adminList.body as { playlists: unknown[] }).playlists, []);
  });

  it('B 不能向 A 的列表加/移作品，A 可以', async () => {
    const work = await seedWorkWithTrack({
      workDir: 'auth-playlist-work',
      relPath: 'a.wav',
      ext: '.wav',
      duration: 1,
      title: 'AuthWork',
    });
    const alice = await createList(app.baseUrl, aliceToken, 'AliceWorks');

    const bobAdd = await authJson(
      app.baseUrl + `/api/playlists/${alice.id}/works`,
      'POST',
      bobToken,
      { workIds: [work.workId] },
    );
    assert.equal(bobAdd.status, 404);

    const aliceAdd = await authJson(
      app.baseUrl + `/api/playlists/${alice.id}/works`,
      'POST',
      aliceToken,
      { workIds: [work.workId] },
    );
    assert.equal(aliceAdd.status, 200);
    assert.deepEqual((aliceAdd.body as { added: number[] }).added, [work.workId]);

    const bobRemove = await authJson(
      app.baseUrl + `/api/playlists/${alice.id}/works/${work.workId}`,
      'DELETE',
      bobToken,
    );
    assert.equal(bobRemove.status, 404);

    const aliceDetail = await getJson(app.baseUrl + '/api/playlists/' + alice.id, headers(aliceToken));
    assert.equal((aliceDetail.body as { totalCount: number }).totalCount, 1);
  });

  it('无 token 的列表请求 401', async () => {
    const res = await getJson(app.baseUrl + '/api/playlists');
    assert.equal(res.status, 401);
  });
});
