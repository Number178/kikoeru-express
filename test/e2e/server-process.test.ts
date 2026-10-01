import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import net from 'net';
import type { AddressInfo } from 'net';
import path from 'path';
import { TEST_ROOT } from '../setup/isolate';
import { waitFor } from '../helpers/wait';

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

describe('E2E：真实进程启动', () => {
  let child: ChildProcess | null = null;
  let output = '';

  after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child!.once('exit', () => resolve()));
    }
  });

  it('node dist-test/src/app.js 能启动并响应 /api/health', async () => {
    const port = await getFreePort();
    const appPath = path.resolve(process.cwd(), 'dist-test/src/app.js');

    child = spawn(process.execPath, [appPath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        KIKOERU_DATA_DIR: TEST_ROOT,
        FREEZE_CONFIG_FILE: 'true',
        KNEX_ENV: 'development',
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });

    await waitFor(() => output.includes('Express server started on port'), {
      timeoutMs: 30000,
      description: '真实进程启动（输出：' + output.slice(-500) + '）',
    });

    const res = await fetch('http://127.0.0.1:' + port + '/api/health');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'OK');
  });
});
