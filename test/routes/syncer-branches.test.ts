/** syncer 的 meta 回退、POST 校验与任务生命周期分支（本地 mock server）。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { waitFor } from '../helpers/wait';
import { config } from '../../src/config';

function syncUrl(mock: MockServer, metaApi: string, trackApi: string, filter: string): string {
  return (
    '/api/syncer?host=' + encodeURIComponent(mock.url) +
    '&metaApi=' + encodeURIComponent(metaApi) +
    '&trackApi=' + encodeURIComponent(trackApi) +
    '&filter=' + encodeURIComponent(filter)
  );
}

describe('syncer 分支', () => {
  let app: TestApp;
  let mock: MockServer;
  before(async () => {
    app = await startTestApp();
    mock = await startMockServer((req, res) => {
      const url = req.url || '';
      if (url.startsWith('/workInfo/')) { res.writeHead(500); res.end('fail'); return; }
      if (url.startsWith('/work/')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 12345 })); return; }
      if (url.startsWith('/meta-noid/')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ title: 'x' })); return; }
      if (url.startsWith('/meta-obj/')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 123 })); return; }
      if (url.startsWith('/tracks-obj/')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ notArray: true })); return; }
      if (url.startsWith('/tracks/')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify([{ title: 'a' }])); return; }
      if (url.startsWith('/d/')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.from('DATA')); return; }
      if (url.startsWith('/slow/')) { setTimeout(() => { try { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.from('DATA')); } catch { /* closed */ } }, 800); return; }
      res.writeHead(404); res.end('nope');
    });
  });
  after(async () => { await mock.close(); await app.close(); });

  it('GET 首次 meta 失败时回退到 id 形式并返回 tracks', async () => {
    const res = await getJson(app.baseUrl + syncUrl(mock, '/workInfo/{code_for_the_work}', '/tracks/{code_for_the_work}', 'RJ000001'));
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, true);
  });

  it('GET meta 无 id / tracks 非数组 / 请求失败均 500', async () => {
    assert.equal((await getJson(app.baseUrl + syncUrl(mock, '/meta-noid/{code_for_the_work}', '/tracks/{code_for_the_work}', 'RJ000002'))).status, 500);
    assert.equal((await getJson(app.baseUrl + syncUrl(mock, '/meta-obj/{code_for_the_work}', '/tracks-obj/{code_for_the_work}', 'RJ000003'))).status, 500);
    assert.equal((await getJson(app.baseUrl + syncUrl(mock, '/boom/{code_for_the_work}', '/tracks/{code_for_the_work}', 'RJ000004'))).status, 500);
  });

  it('POST 参数校验：openlist 501 / 路径缺失 500 / 空参数 500', async () => {
    const prevRoots = config.rootFolders;
    try {
      config.rootFolders = [
        ...prevRoots,
        { name: 'ol-branch', type: 'openlist', url: 'http://x', basePath: '/', username: 'u', password: 'p' },
      ] as unknown as typeof config.rootFolders;
      assert.equal((await jsonRequest(app.baseUrl + '/api/syncer', 'POST', {
        host: mock.url, code: 'RJ100001', rootFolderName: 'ol-branch', overwrite: false, treeTracks: [{ title: 'a', type: 'file' }],
      })).status, 501);

      config.rootFolders = [
        ...prevRoots,
        { name: 'ghost-branch', type: 'local', path: '/no/such/dir-xyz' },
      ] as unknown as typeof config.rootFolders;
      assert.equal((await jsonRequest(app.baseUrl + '/api/syncer', 'POST', {
        host: mock.url, code: 'RJ100002', rootFolderName: 'ghost-branch', overwrite: false, treeTracks: [{ title: 'a', type: 'file' }],
      })).status, 500);
    } finally {
      config.rootFolders = prevRoots;
    }

    assert.equal((await jsonRequest(app.baseUrl + '/api/syncer', 'POST', {
      host: mock.url, code: '', rootFolderName: 'test', overwrite: false, treeTracks: [],
    })).status, 500);
  });

  it('GET 参数全为空返回 500', async () => {
    const res = await getJson(app.baseUrl + '/api/syncer?host=&metaApi=&trackApi=&filter=');
    assert.equal(res.status, 500);
    assert.equal((res.body as { error?: string }).error, 'parameter should not be empty');
  });

  it('realDownloadTask 内部异常：任务标记 error/finished', async () => {
    const code = 'bad\u0000code';
    const post = await jsonRequest(app.baseUrl + '/api/syncer', 'POST', {
      host: mock.url, code, rootFolderName: 'test', overwrite: false,
      treeTracks: [{ title: 'a.bin', type: 'file', mediaDownloadUrl: mock.url + '/d/a.bin' }],
    });
    assert.equal(post.status, 200);
    await waitFor(async () => {
      const list = await getJson(app.baseUrl + '/api/syncer/task');
      const task = (list.body as { info: Array<{ code: string; error?: boolean; finished?: boolean }> }).info.find((t) => t.code === code);
      return Boolean(task?.error && task?.finished);
    }, { timeoutMs: 10000, description: 'syncer 内部异常任务结束' });
  });

  it('同 code 任务未完成且不覆盖返回 500', async () => {
    const code = 'RJ999002';
    const tree = [{ title: 'a.bin', type: 'file', mediaDownloadUrl: mock.url + '/slow/a.bin' }];
    const first = await jsonRequest(app.baseUrl + '/api/syncer', 'POST', { host: mock.url, code, rootFolderName: 'test', overwrite: false, treeTracks: tree });
    assert.equal(first.status, 200);

    const conflict = await jsonRequest(app.baseUrl + '/api/syncer', 'POST', { host: mock.url, code, rootFolderName: 'test', overwrite: false, treeTracks: tree });
    assert.equal(conflict.status, 500);

    // 等任务结束，避免测试结束后仍有异步下载活动
    await waitFor(async () => {
      const list = await getJson(app.baseUrl + '/api/syncer/task');
      const tasks = (list.body as { info: Array<{ code: string; finished?: boolean }> }).info.filter((t) => t.code === code);
      return tasks.length > 0 && tasks.every((t) => t.finished);
    }, { timeoutMs: 15000, description: 'syncer slow tasks 结束' });
  });

  it('DELETE 运行中的任务返回 500', async () => {
    const code = 'RJ999003';
    const tree = [{ title: 'a.bin', type: 'file', mediaDownloadUrl: mock.url + '/slow/a.bin' }];
    await jsonRequest(app.baseUrl + '/api/syncer', 'POST', { host: mock.url, code, rootFolderName: 'test', overwrite: false, treeTracks: tree });
    const list = await getJson(app.baseUrl + '/api/syncer/task');
    const task = (list.body as { info: Array<{ id: string; code: string }> }).info.find((t) => t.code === code);
    assert.ok(task, '任务应存在');
    assert.equal((await jsonRequest(app.baseUrl + '/api/syncer/task?id=' + task.id, 'DELETE')).status, 500);

    await waitFor(async () => {
      const list2 = await getJson(app.baseUrl + '/api/syncer/task');
      const t = (list2.body as { info: Array<{ id: string; finished?: boolean }> }).info.find((x) => x.id === task.id);
      return Boolean(t?.finished);
    }, { timeoutMs: 15000, description: 'syncer slow task 结束' });
  });

  it('POST 任务后可按 id 查询 / 停止 / 重启 / 删除', async () => {
    const code = 'RJ999001';
    const post = await jsonRequest(app.baseUrl + '/api/syncer', 'POST', {
      host: mock.url,
      code,
      rootFolderName: 'test',
      overwrite: false,
      treeTracks: [{ title: 'sub', type: 'folder', children: [{ title: 'a.bin', type: 'file', mediaDownloadUrl: mock.url + '/d/a.bin' }] }],
    });
    assert.equal(post.status, 200);

    const list = await getJson(app.baseUrl + '/api/syncer/task');
    const task = (list.body as { info: Array<{ id: string; code: string }> }).info.find((t) => t.code === code);
    assert.ok(task, '任务应出现在列表里');

    const byId = await getJson(app.baseUrl + '/api/syncer/task?id=' + task.id);
    assert.equal(byId.status, 200);
    assert.equal((byId.body as { success?: boolean }).success, true);

    assert.equal((await jsonRequest(app.baseUrl + '/api/syncer/task/stop?id=' + task.id, 'POST', {})).status, 200);
    assert.equal((await jsonRequest(app.baseUrl + '/api/syncer/task/restart?id=' + task.id, 'POST', {})).status, 200);

    await waitFor(async () => {
      const res = await getJson(app.baseUrl + '/api/syncer/task?id=' + task.id);
      return (res.body as { info?: Array<{ finished?: boolean }> }).info?.[0]?.finished === true;
    }, { timeoutMs: 15000, description: 'syncer 任务完成' });

    assert.equal((await jsonRequest(app.baseUrl + '/api/syncer/task?id=' + task.id, 'DELETE')).status, 200);
    assert.equal((await getJson(app.baseUrl + '/api/syncer/task?id=' + task.id)).status, 404);
  });
});
