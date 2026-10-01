/**
 * scannerModules 真实网络分支：通过替换 axios / dlsite-new / asmrOne / db 的导出，
 * 在主进程里跑通 performCoverScan 的封面下载与 performUpdate 的 dynamic/full 抓取路径。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { seedWorkWithTrack } from '../helpers/db';
import { knex } from '../../src/database/db';
import { performCoverScan, performUpdate } from '../../src/filesystem/scannerModules';
import * as axiosModule from '../../src/scraper/axios';
import * as dlsiteModule from '../../src/scraper/dlsite-new';
import * as asmrModule from '../../src/scraper/asmrOne';
import * as dbModule from '../../src/database/db';

interface MutableModule { [key: string]: unknown }

const original = {
  retryGet: (axiosModule as unknown as MutableModule).retryGet,
  getCoverUrlsFromDLsite: (dlsiteModule as unknown as MutableModule).getCoverUrlsFromDLsite,
  newDLSiteDynamicExtended: (dlsiteModule as unknown as MutableModule).newDLSiteDynamicExtended,
  newScrapeWorkMetadataFromDLsite: (dlsiteModule as unknown as MutableModule).newScrapeWorkMetadataFromDLsite,
  getCoverUrlsFromAsmrOne: (asmrModule as unknown as MutableModule).getCoverUrlsFromAsmrOne,
  updateWorkMetadata: (dbModule as unknown as MutableModule).updateWorkMetadata,
};

function patch(module: unknown, key: string, value: unknown): void {
  (module as MutableModule)[key] = value;
}

function restore(): void {
  patch(axiosModule, 'retryGet', original.retryGet);
  patch(dlsiteModule, 'getCoverUrlsFromDLsite', original.getCoverUrlsFromDLsite);
  patch(dlsiteModule, 'newDLSiteDynamicExtended', original.newDLSiteDynamicExtended);
  patch(dlsiteModule, 'newScrapeWorkMetadataFromDLsite', original.newScrapeWorkMetadataFromDLsite);
  patch(asmrModule, 'getCoverUrlsFromAsmrOne', original.getCoverUrlsFromAsmrOne);
  patch(dbModule, 'updateWorkMetadata', original.updateWorkMetadata);
}

/** 调用以 process.exit 结尾的编排函数：拦截 exit / destroy，返回退出码。 */
async function runInterceptingExit(fn: () => Promise<void>): Promise<number | undefined> {
  const originalExit = process.exit;
  const originalDestroy = Object.getOwnPropertyDescriptor(knex, 'destroy');
  let code: number | undefined;
  (process as unknown as { exit: (c?: number) => void }).exit = (c?: number) => {
    code = c;
    throw new Error('__test_exit__');
  };
  Object.defineProperty(knex, 'destroy', { value: async () => {}, configurable: true, writable: true });
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__test_exit__') throw err;
  } finally {
    process.exit = originalExit;
    if (originalDestroy) Object.defineProperty(knex, 'destroy', originalDestroy);
  }
  return code;
}

describe('scanner 真实网络分支（替换模块导出）', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => {
    restore();
    await app.close();
  });

  it('performCoverScan 下载缺失封面 → added 并上报 result', async () => {
    patch(axiosModule, 'retryGet', async () => ({ data: Buffer.from('fake-image') }));
    patch(dlsiteModule, 'getCoverUrlsFromDLsite', async () => ({ main: 'http://x/main.jpg', sam: 'http://x/sam.jpg', '240x240': 'http://x/240.jpg' }));
    patch(asmrModule, 'getCoverUrlsFromAsmrOne', async (): Promise<null> => null);

    await knex('t_work').del();
    const seeded = await seedWorkWithTrack({ workDir: 'network-cover/RJ200001', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    const code = await runInterceptingExit(() => performCoverScan(seeded.workId));
    assert.equal(code, 0);
  });

  it('performUpdate dynamic 模式抓取并写入 → updated（不退出）', async () => {
    patch(dlsiteModule, 'newDLSiteDynamicExtended', async (id: number) => ({ id, price: 100 }));
    patch(dbModule, 'updateWorkMetadata', async () => {});

    await knex('t_work').del();
    await seedWorkWithTrack({ workDir: 'network-update-dyn/RJ200002', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    const code = await runInterceptingExit(() => performUpdate({}));
    assert.equal(code, undefined);
  });

  it('performUpdate full 模式走 static+dynamic → updated（不退出）', async () => {
    patch(dlsiteModule, 'newScrapeWorkMetadataFromDLsite', async (id: number) => ({ id, price: 100 }));
    patch(dbModule, 'updateWorkMetadata', async () => {});

    await knex('t_work').del();
    await seedWorkWithTrack({ workDir: 'network-update-full/RJ200003', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    const code = await runInterceptingExit(() => performUpdate({ refreshAll: true }));
    assert.equal(code, undefined);
  });

  it('performUpdate 写入失败时走 catch → exit(1)', async () => {
    patch(dlsiteModule, 'newDLSiteDynamicExtended', async (id: number) => ({ id }));
    patch(dbModule, 'updateWorkMetadata', async () => { throw new Error('update boom'); });

    await knex('t_work').del();
    await seedWorkWithTrack({ workDir: 'network-update-fail/RJ200004', relPath: 'a.mp3', ext: '.mp3', duration: 1 });
    const code = await runInterceptingExit(() => performUpdate({}));
    assert.equal(code, 1);
  });
});
