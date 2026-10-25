/**
 * helpers/ports 的门禁：随机端口不能落在 fetch 的坏端口上。
 * 背景见 test/helpers/ports.ts（undici 命中坏端口会直接抛 bad port，连接都不建立）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import {
  FETCH_BLOCKED_PORTS,
  isFetchBlockedPort,
  listenOnFetchSafePort,
  getFreeFetchSafePort,
} from '../helpers/ports';
import type { FetchSafeListenable } from '../helpers/ports';

/** 造一个假 server：listen 依次吐出给定端口，close 计数。 */
function fakeServer(ports: number[]) {
  let index = 0;
  let current: number | null = null;
  let closeCount = 0;
  const handlers = new Map<string, Array<() => void>>();
  const srv = {
    listen(_port: number, _host: string, cb: () => void): unknown {
      current = ports[index++] ?? 0;
      setImmediate(cb);
      return srv;
    },
    close(cb?: (err?: Error) => void): unknown {
      closeCount++;
      current = null;
      if (cb) setImmediate(() => cb());
      return srv;
    },
    address() {
      return current === null ? null : { address: '127.0.0.1', family: 'IPv4', port: current };
    },
    once(event: string, handler: () => void): unknown {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return srv;
    },
    off(event: string, handler: () => void): unknown {
      handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler));
      return srv;
    },
  };
  return { server: srv as unknown as FetchSafeListenable, closeCount: () => closeCount };
}

describe('isFetchBlockedPort', () => {
  it('识别 Fetch 规范里的坏端口', () => {
    for (const port of [0, 6666, 6667, 6697, 6566, 10080, 6000, 5060]) {
      assert.equal(isFetchBlockedPort(port), true, `${port} 应为坏端口`);
    }
  });

  it('普通应用端口不算坏端口', () => {
    for (const port of [3000, 8080, 8888, 1024, 14999, 49152]) {
      assert.equal(isFetchBlockedPort(port), false, `${port} 不应为坏端口`);
    }
  });

  it('清单里不含 1024–14999 之外的误录项（抽查边界）', () => {
    // 本机 Windows 动态端口范围为 1024–14999，坏端口都应为真实的 Fetch 规范端口
    const inRange = [...FETCH_BLOCKED_PORTS].filter((p) => p >= 1024 && p <= 14999);
    assert.deepEqual(
      [...inRange].sort((a, b) => a - b),
      [1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080],
    );
  });
});

describe('listenOnFetchSafePort', () => {
  it('命中坏端口时关闭并重绑，直到拿到安全端口', async () => {
    const fake = fakeServer([6566, 6669, 8123]);
    const port = await listenOnFetchSafePort(fake.server);
    assert.equal(port, 8123);
    assert.equal(fake.closeCount(), 2, '两个坏端口都应被关闭');
  });

  it('第一次就安全时不重绑', async () => {
    const fake = fakeServer([8123]);
    assert.equal(await listenOnFetchSafePort(fake.server), 8123);
    assert.equal(fake.closeCount(), 0);
  });

  it('连续命中坏端口达到上限时抛错，而不是静默返回坏端口', async () => {
    const fake = fakeServer([6566, 6666, 6697]);
    await assert.rejects(() => listenOnFetchSafePort(fake.server, '127.0.0.1', 2), /坏端口/);
  });

  it('真实 server：选中的端口能被全局 fetch 访问', async () => {
    const server = http.createServer((_req, res) => { res.end('ok'); });
    try {
      const port = await listenOnFetchSafePort(server);
      assert.equal(isFetchBlockedPort(port), false);
      const res = await fetch('http://127.0.0.1:' + port + '/');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'ok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('getFreeFetchSafePort', () => {
  it('返回的端口安全且可再次绑定', async () => {
    const port = await getFreeFetchSafePort();
    assert.equal(isFetchBlockedPort(port), false);
    const server = http.createServer((_req, res) => { res.end('ok'); });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve());
      });
      const res = await fetch('http://127.0.0.1:' + port + '/');
      assert.equal(res.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
