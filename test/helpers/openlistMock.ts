import type http from 'http';
import { sendJson } from './mockServer';

interface RawEntry { name: string; is_dir?: boolean; size?: number; modified?: string; }

function hostOf(req: http.IncomingMessage): string {
  return req.headers.host || '127.0.0.1';
}

/** 按路径返回目录内容：递归到 /folder-a 即终止（避免 listRecursive 死循环）。 */
const TREE: Record<string, RawEntry[]> = {
  '/': [
    { name: 'folder-a', is_dir: true, size: 0, modified: '2020-01-01T00:00:00Z' },
    { name: 'file-a.mp3', is_dir: false, size: 123, modified: '2020-01-01T00:00:00Z' },
  ],
  '/folder-a': [
    { name: 'nested.mp3', is_dir: false, size: 55, modified: '2020-01-01T00:00:00Z' },
    { name: 'skip.tmp', is_dir: false, size: 1, modified: '2020-01-01T00:00:00Z' },
  ],
};

const reloginSeen = new Set<string>();

/** 模拟 OpenList：登录 / fs/get / fs/list / fs/rename + 直链 /d/。 */
export function openlistMock(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = req.url || '';
  const host = hostOf(req);

  if (url.startsWith('/d/')) {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.from('BINARY:' + decodeURIComponent(url.slice(3))));
    return;
  }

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
      const p = String(body.path ?? '');
      if (p === '/missing') { sendJson(res, { code: 404, message: 'object not found', data: null }); return; }
      if (p === '/relogin') {
        if (!reloginSeen.has(p)) {
          reloginSeen.add(p);
          sendJson(res, { code: 401, message: 'token expired', data: null });
          return;
        }
        sendJson(res, { code: 200, message: 'ok', data: { name: 'relogin', is_dir: true, size: 0, modified: '2020-01-01T00:00:00Z' } });
        return;
      }
      if (p === '/boom') { sendJson(res, { code: 500, message: 'server error', data: null }); return; }
      if (p === '/external.mp3') {
        sendJson(res, { code: 200, message: 'ok', data: { name: 'external.mp3', is_dir: false, size: 1, modified: '2020-01-01T00:00:00Z', raw_url: 'http://mock/d/external.mp3' } });
        return;
      }
      if (p === '/weird.mp3') {
        sendJson(res, { code: 200, message: 'ok', data: { name: 'weird.mp3', is_dir: false, size: 1, modified: '2020-01-01T00:00:00Z', raw_url: 'not-a-url' } });
        return;
      }
      if (p.endsWith('.mp3') || p.endsWith('.tmp') || p.endsWith('.txt') || p.endsWith('.lrc')) {
        const name = p.split('/').pop();
        sendJson(res, { code: 200, message: 'ok', data: { name, is_dir: false, size: 123, modified: '2020-01-01T00:00:00Z', raw_url: `http://${host}/d/${name}` } });
        return;
      }
      sendJson(res, { code: 200, message: 'ok', data: { name: 'root', is_dir: true, size: 0, modified: '2020-01-01T00:00:00Z' } });
      return;
    }
    if (url === '/api/fs/list') {
      const p = String(body.path ?? '/');
      const content = TREE[p] || [];
      sendJson(res, { code: 200, message: 'ok', data: { content, total: content.length } });
      return;
    }
    if (url === '/api/fs/rename') {
      sendJson(res, { code: 200, message: 'ok', data: null });
      return;
    }
    sendJson(res, { code: 404, message: 'not found', data: null });
  });
}
