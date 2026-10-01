import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'net';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { makeApp, runServer } from '../../src/app';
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

function listenOnServer(server: Server): Promise<AddressInfo> {
  return new Promise((resolve) => {
    if (server.listening) { resolve(server.address() as AddressInfo); return; }
    server.once('listening', () => resolve(server.address() as AddressInfo));
  });
}

describe('runServer（进程内，覆盖 app.js 的启动逻辑）', () => {
  const servers: Server[] = [];
  after(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  async function startOnce(blockRemote: boolean): Promise<number> {
    const port = await getFreePort();
    const prevPort = config.listenPort;
    const prevBlock = config.blockRemoteConnection;
    config.listenPort = port;
    config.blockRemoteConnection = blockRemote;
    try {
      const server = runServer(makeApp());
      servers.push(server);
      const addr = await listenOnServer(server);
      const res = await fetch('http://127.0.0.1:' + addr.port + '/api/health');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'OK');
      return addr.port;
    } finally {
      config.listenPort = prevPort;
      config.blockRemoteConnection = prevBlock;
    }
  }

  it('默认绑定（0.0.0.0 分支）可响应 /api/health', async () => {
    const port = await startOnce(false);
    assert.ok(port > 0);
  });

  it('blockRemoteConnection=true（localhost 分支）可响应 /api/health', async () => {
    const port = await startOnce(true);
    assert.ok(port > 0);
  });
});
