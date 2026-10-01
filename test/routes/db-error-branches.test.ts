/** 通过销毁 knex 连接模拟数据库故障，覆盖各路由的 catch / next(err) 错误分支。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, jsonRequest, request } from '../helpers/http';
import { knex } from '../../src/database/db';

describe('数据库故障时的错误分支', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('断开数据库后各接口走 catch / next(err) 返回 500', async () => {
    await knex.destroy();

    // review：GET 查询 catch + PUT 更新 catch
    assert.equal((await getJson(app.baseUrl + '/api/review')).status, 500);
    assert.equal((await jsonRequest(app.baseUrl + '/api/review', 'PUT', { work_id: 1, rating: 1 })).status, 500);

    // play_histroy：GET/PUT catch + DELETE next(err)
    assert.equal((await getJson(app.baseUrl + '/api/histroy')).status, 500);
    assert.equal((await jsonRequest(app.baseUrl + '/api/histroy', 'PUT', { work_id: 1, state: {} })).status, 500);
    assert.equal((await jsonRequest(app.baseUrl + '/api/histroy', 'DELETE', { work_id: 1 })).status, 500);

    // auth：登录查询 catch
    const login = await postJson(app.baseUrl + '/api/auth/me', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: 'admin' }),
    });
    assert.equal(login.status, 500);

    // media-process：新转码/响度接口的 next(err)
    assert.equal((await getJson(app.baseUrl + '/api/media/task/transcode/status/1/0')).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/media/task/transcode/start/1/0')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/media/task/loudnorm/status/1/0')).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/media/task/loudnorm/start/1/0')).status, 500);

    // metadata：作品相关路由的 catch
    assert.equal((await getJson(app.baseUrl + '/api/work/1/fileinfo')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/work/1/trackinfo')).status, 500);
    assert.equal((await request(app.baseUrl + '/api/work/1', { method: 'DELETE' })).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/work/1/cover')).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/work/scan/1')).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/work/fix/gbk/1')).status, 500);

    // metadata：列表/搜索/按社团取作品 catch
    assert.equal((await getJson(app.baseUrl + '/api/works')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/search?keyword=x')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/circles/0/works')).status, 500);

    // credentials：GET users catch + POST/PUT/DELETE 的 next(err)
    assert.equal((await getJson(app.baseUrl + '/api/credentials/users')).status, 500);
    assert.equal((await jsonRequest(app.baseUrl + '/api/credentials/user', 'POST', { name: 'user99', password: 'secret', group: 'user' })).status, 500);
    assert.equal((await jsonRequest(app.baseUrl + '/api/credentials/user', 'PUT', { name: 'user99', newPassword: 'secret' })).status, 500);
    assert.equal((await jsonRequest(app.baseUrl + '/api/credentials/user', 'DELETE', { users: [{ name: 'user99' }] })).status, 500);

    // translate：各接口 catch / next(err)
    const lyric = app.baseUrl + '/api/lyric';
    assert.equal((await getJson(lyric + '/translate?page=1&status=[]')).status, 500);
    assert.equal((await jsonRequest(lyric + '/translate/1/0', 'PUT', {})).status, 500);
    assert.equal((await getJson(lyric + '/translate/get?id=1&secret=x')).status, 500);
    assert.equal((await jsonRequest(lyric + '/translate/redo/1', 'POST', {})).status, 500);
    assert.equal((await jsonRequest(lyric + '/translate/acquire', 'POST', { worker_name: 'w' })).status, 500);
    assert.equal((await jsonRequest(lyric + '/translate/status', 'POST', { id: '1', secret: 'x', worker_status: 'y' })).status, 500);
    assert.equal((await jsonRequest(lyric + '/translate/1', 'DELETE', {})).status, 500);
    assert.equal((await jsonRequest(lyric + '/translate/finish', 'POST', { id: 1, secret: 'x', success: true, lrc_content: '' })).status, 500);
    assert.equal((await getJson(lyric + '/translate/lrc?id=1')).status, 500);
    assert.equal((await getJson(lyric + '/translate/download?id=1&secret=x')).status, 404);

    // config：PUT 改 tagLanguage 与 refresh-tags 的 DB catch
    assert.equal((await jsonRequest(app.baseUrl + '/api/config/admin', 'PUT', { config: { tagLanguage: 'ja-jp' } })).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/config/admin/refresh-tags')).status, 500);

    // scan：orphan-works 查询 catch 与 work-queue 入队 catch
    assert.equal((await getJson(app.baseUrl + '/api/scan/orphan-works')).status, 500);
    assert.equal((await postJson(app.baseUrl + '/api/scan/work-queue', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) })).status, 500);
  });
});
