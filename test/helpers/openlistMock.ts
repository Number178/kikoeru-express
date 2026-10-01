import type http from 'http';
import { sendJson } from './mockServer';

/** 模拟 OpenList：登录 / fs/get / fs/list */
export function openlistMock(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = req.url || '';
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body: Record<string, unknown>;
    try { body = JSON.parse(raw || '{}'); } catch { body = {}; }

    if (url === '/api/auth/login') {
      if (body.username === 'bad') { sendJson(res, { code: 401, message: 'bad credentials', data: null }); return; }
      sendJson(res, { code: 200, message: 'ok', data: { token: 'tok-1' } });
      return;
    }
    if (url === '/api/fs/get') {
      if (body.path === '/missing') { sendJson(res, { code: 404, message: 'object not found', data: null }); return; }
      sendJson(res, { code: 200, message: 'ok', data: {
        name: 'root', is_dir: true, size: 0, modified: '2020-01-01T00:00:00Z', raw_url: 'http://mock/d/root',
      } });
      return;
    }
    if (url === '/api/fs/list') {
      sendJson(res, { code: 200, message: 'ok', data: {
        content: [
          { name: 'folder-a', is_dir: true, size: 0, modified: '2020-01-01T00:00:00Z' },
          { name: 'file-a.mp3', is_dir: false, size: 123, modified: '2020-01-01T00:00:00Z' },
        ],
        total: 2,
      } });
      return;
    }
    sendJson(res, { code: 404, message: 'not found', data: null });
  });
}
