/** 在进程内启动被测 Express app（随机端口），供集成测试使用。 */
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { makeApp } from '../../src/app';
import { config } from '../../src/config';
import { initDatabase } from '../../src/database/init';
import { initProviders } from '../../src/filesystem/backend/registry';
import { initSocket } from '../../src/socket';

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
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  initSocket(server);
  const { port } = server.address() as AddressInfo;
  return {
    server,
    port,
    baseUrl: 'http://127.0.0.1:' + port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}
