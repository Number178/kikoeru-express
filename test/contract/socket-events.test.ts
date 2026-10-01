import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import manifest from './socket-events.manifest.json';
import { collectSocketEvents } from '../helpers/socketEvents';
import type { SocketEventManifest } from '../helpers/socketEvents';

describe('WebSocket 事件清单门禁', () => {
  it('socket.ts 事件与 manifest 一致', () => {
    const actual = collectSocketEvents();
    const expected = manifest as SocketEventManifest;

    assert.deepEqual(
      actual.clientToServer,
      [...expected.clientToServer].sort(),
      '客户端 → 服务端事件有变化，请同步 test/contract/socket-events.manifest.json',
    );
    assert.deepEqual(
      actual.serverToClient,
      [...expected.serverToClient].sort(),
      '服务端 → 客户端事件有变化，请同步 test/contract/socket-events.manifest.json',
    );
  });
});
