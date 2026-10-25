/** 进程内 HTTP mock server，供 syncer / browse openlist 等需要外部 host 的用例。 */
import http from 'http';
import { listenOnFetchSafePort } from './ports';

export interface MockServer {
  url: string;
  close(): Promise<void>;
}

export async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<MockServer> {
  const server = http.createServer(handler);
  // 用 fetch 访问，端口不能落在坏端口上（见 helpers/ports.ts）
  const port = await listenOnFetchSafePort(server);
  return {
    url: 'http://127.0.0.1:' + port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function sendJson(res: http.ServerResponse, body: unknown, status = 200): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}
