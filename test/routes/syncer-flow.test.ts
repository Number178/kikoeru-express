import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { startMockServer, sendJson } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { waitFor } from '../helpers/wait';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

const FILE_BYTES = Buffer.from('hello-kikoeru-sync');

function mockHandler(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = req.url || '';
  if (url.startsWith('/meta-no-id/')) { sendJson(res, {}); return; }
  if (url.startsWith('/meta/')) { sendJson(res, { id: 42 }); return; }
  if (url.startsWith('/tracks/')) {
    sendJson(res, [{ title: 'a.wav', type: 'file', mediaDownloadUrl: '/file/a.wav' }]);
    return;
  }
  if (url === '/file/dl.wav') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(FILE_BYTES.length) });
    res.end(FILE_BYTES);
    return;
  }
  res.writeHead(404);
  res.end();
}

describe('syncer 流程（本地 mock host）', () => {
  let app: TestApp;
  let mock: MockServer;
  before(async () => {
    app = await startTestApp();
    mock = await startMockServer(mockHandler);
  });
  after(async () => {
    await mock.close();
    await app.close();
  });

  const encoded = (s: string) => encodeURIComponent(s);

  it('GET /syncer 拉取 meta + tracks', async () => {
    const url = app.baseUrl + '/api/syncer'
      + '?host=' + encoded(mock.url)
      + '&metaApi=' + encoded('/meta/{code_for_the_work}')
      + '&trackApi=' + encoded('/tracks/{code_for_the_work}')
      + '&filter=' + encoded('x');
    const res = await getJson(url);
    assert.equal(res.status, 200);
    const body = res.body as { success?: boolean; tracks?: Array<{ title: string }> };
    assert.equal(body.success, true);
    assert.equal(body.tracks?.[0]?.title, 'a.wav');
  });

  it('GET /syncer meta 无 id 时 500', async () => {
    const url = app.baseUrl + '/api/syncer'
      + '?host=' + encoded(mock.url)
      + '&metaApi=' + encoded('/meta-no-id/{code_for_the_work}')
      + '&trackApi=' + encoded('/tracks/{code_for_the_work}')
      + '&filter=' + encoded('x');
    const res = await getJson(url);
    assert.equal(res.status, 500);
    assert.equal((res.body as { success?: boolean }).success, false);
  });

  it('POST /syncer 真实下载写盘；任务列表/停止/删除', async () => {
    const code = 'RJ900001';
    const res = await jsonRequest(app.baseUrl + '/api/syncer', 'POST', {
      host: mock.url,
      code,
      rootFolderName: 'test',
      overwrite: true,
      treeTracks: [{ title: 'dl.wav', type: 'file', mediaDownloadUrl: '/file/dl.wav' }],
    });
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, true);

    const task = await waitFor(async () => {
      const list = await getJson(app.baseUrl + '/api/syncer/task');
      const info = (list.body as { info?: Array<{ id: string; code: string; finished: boolean; error: boolean }> }).info || [];
      const found = info.find((t) => t.code === code);
      return found && found.finished ? found : undefined;
    }, { timeoutMs: 30000, description: '同步任务完成' });

    assert.equal(task.error, false, '任务不应报错');
    const written = path.join(TEST_MEDIA_ROOT, code, 'dl.wav');
    assert.ok(fs.existsSync(written), '文件应写入 ' + written);
    assert.deepEqual(fs.readFileSync(written), FILE_BYTES);

    const stop = await jsonRequest(app.baseUrl + '/api/syncer/task/stop?id=' + task.id, 'POST', {});
    assert.equal(stop.status, 200);

    const del = await jsonRequest(app.baseUrl + '/api/syncer/task?id=' + task.id, 'DELETE');
    assert.equal(del.status, 200);
    assert.equal((del.body as { success?: boolean }).success, true);
  });
});
