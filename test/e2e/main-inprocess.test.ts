import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'net';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { main } from '../../src/app';
import { config } from '../../src/config';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

describe('main（进程内，覆盖 initDatabase + initProviders + runServer）', () => {
  let server: Server | null = null;
  after(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  });

  it('main() 启动后可响应 /api/health', async () => {
    const port = await getFreePort();
    const prevPort = config.listenPort;
    config.listenPort = port;
    try {
      server = await main();
      if (!server.listening) {
        await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
      }
      const res = await fetch('http://127.0.0.1:' + port + '/api/health');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'OK');
    } finally {
      config.listenPort = prevPort;
    }
  });
});
