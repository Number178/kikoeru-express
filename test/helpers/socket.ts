/** socket.io v2 客户端封装：连接、等待事件。 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ioClient = require('socket.io-client');

export interface TestSocket {
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  emit(event: string, payload?: unknown): void;
  disconnect(): void;
}

/** 等待单个事件；超时 reject。务必在 emit 之前调用。 */
export function waitForEvent<T = unknown>(socket: TestSocket, event: string, timeoutMs = 30000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const handler = (payload: unknown): void => {
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(payload as T);
    };
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error('等待 socket 事件超时: ' + event));
    }, timeoutMs);
    socket.on(event, handler);
  });
}

/** 等待多个事件中的任意一个先到，返回事件名与 payload。 */
export function waitForAnyEvent(
  socket: TestSocket,
  events: string[],
  timeoutMs = 30000,
): Promise<{ event: string; payload: unknown }> {
  return new Promise((resolve, reject) => {
    const handlers: Array<{ event: string; handler: (payload: unknown) => void }> = [];
    const cleanup = (): void => {
      clearTimeout(timer);
      for (const h of handlers) socket.off(h.event, h.handler);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('等待 socket 事件超时: ' + events.join(' / ')));
    }, timeoutMs);
    for (const event of events) {
      const handler = (payload: unknown): void => {
        cleanup();
        resolve({ event, payload });
      };
      handlers.push({ event, handler });
      socket.on(event, handler);
    }
  });
}

/** 连接测试服务器并等待连接成功的 success 事件。传 token 时会带在 query 上供 socketio-jwt-auth 校验。 */
export async function connectSocket(port: number, timeoutMs = 10000, options: { token?: string } = {}): Promise<TestSocket> {
  const socket = ioClient('http://127.0.0.1:' + port, {
    transports: ['websocket'],
    forceNew: true,
    ...(options.token ? { query: { auth_token: options.token } } : {}),
  }) as TestSocket;
  await waitForEvent(socket, 'success', timeoutMs);
  return socket;
}
