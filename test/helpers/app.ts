/** 在进程内启动被测 Express app（随机端口），供集成测试使用。 */
import http from 'http';
import type { Server } from 'http';
import { makeApp } from '../../src/app';
import { config } from '../../src/config';
import { initDatabase } from '../../src/database/init';
import { initProviders } from '../../src/filesystem/backend/registry';
import { initSocket } from '../../src/socket';
import { listenOnFetchSafePort } from './ports';

export interface TestApp {
  server: Server;
  baseUrl: string;
  port: number;
  close(): Promise<void>;
}

export async function startTestApp(options: { auth?: boolean } = {}): Promise<TestApp> {
  if (options.auth) config.auth = true;
  await initDatabase();
  await initProviders();
  const app = makeApp();
  const server = http.createServer(app);
  // 不能裸 listen(0)：随机端口若落在 fetch 的坏端口上，undici 会直接拒连（bad port），
  // 导致整个用例文件的 fetch 断言一起失败。详见 helpers/ports.ts。
  const port = await listenOnFetchSafePort(server);
  initSocket(server);
  return {
    server,
    port,
    baseUrl: 'http://127.0.0.1:' + port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err?: Error) => (err ? reject(err) : resolve()));
    }),
  };
}
