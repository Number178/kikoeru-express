/** 从 src/socket.ts 静态提取 socket.io 事件名，用于「事件清单门禁」。 */
import fs from 'fs';
import path from 'path';

// __dirname 运行时是 <root>/dist-test/test/helpers
const SOCKET_SOURCE = path.resolve(__dirname, '../../../src/socket.ts');

export interface SocketEventManifest {
  clientToServer: string[];
  serverToClient: string[];
}

/** 排除 socket.io 保留事件与 IPC 消息（scanner.send 不是 socket 事件） */
const IGNORED_CLIENT_EVENTS = new Set(['error', 'disconnect']);

export function collectSocketEvents(): SocketEventManifest {
  const src = fs.readFileSync(SOCKET_SOURCE, 'utf8');
  const client = new Set<string>();
  const server = new Set<string>();

  const onRe = /socket\.on\(\s*['"]([A-Za-z_]+)['"]/g;
  const emitRe = /(?:socket|io)\.emit\(\s*['"]([A-Za-z_]+)['"]/g;

  let m: RegExpExecArray | null;
  while ((m = onRe.exec(src)) !== null) {
    if (!IGNORED_CLIENT_EVENTS.has(m[1])) client.add(m[1]);
  }
  while ((m = emitRe.exec(src)) !== null) {
    server.add(m[1]);
  }

  return {
    clientToServer: Array.from(client).sort(),
    serverToClient: Array.from(server).sort(),
  };
}
