/** metadata 未覆盖分支：!loc 防御分支、抓封面 else、修复 GBK 内层 catch、删除封面异常。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import * as registry from '../../src/filesystem/backend/registry';
import * as scannerModules from '../../src/filesystem/scannerModules';
import * as fsUtils from '../../src/filesystem/utils';

describe('metadata 分支补充', { skip: hasFfmpeg() ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('tracks / work-scan 在 resolveWork 返回 null 时 500', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(1), title: 'MetaNoLoc', duration: 1 });
    const original = registry.resolveWork;
    (registry as unknown as { resolveWork: unknown }).resolveWork = (): null => null;
    try {
      const tracks = await getJson(app.baseUrl + '/api/tracks/' + seeded.workId);
      assert.equal(tracks.status, 500);
      assert.match(tracks.text, /找不到文件夹/);

      const scan = await jsonRequest(app.baseUrl + '/api/work/scan/' + seeded.workId, 'POST', {});
      assert.equal(scan.status, 500);
      assert.match(scan.text, /没有找到rootFolder/);
    } finally {
      (registry as unknown as { resolveWork: unknown }).resolveWork = original;
    }
  });

  it('抓封面返回值非 added/skipped 时 500', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(1), title: 'MetaCover', duration: 1 });
    const original = scannerModules.fetchCoverForWork;
    (scannerModules as unknown as { fetchCoverForWork: unknown }).fetchCoverForWork = async (): Promise<string> => 'error';
    try {
      const res = await jsonRequest(app.baseUrl + '/api/work/' + seeded.workId + '/cover', 'POST', {});
      assert.equal(res.status, 500);
      assert.match(res.text, /封面抓取失败/);
    } finally {
      (scannerModules as unknown as { fetchCoverForWork: unknown }).fetchCoverForWork = original;
    }
  });

  it('抓封面返回 added 时 200', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(1), title: 'MetaCoverAdded', duration: 1 });
    const original = scannerModules.fetchCoverForWork;
    (scannerModules as unknown as { fetchCoverForWork: unknown }).fetchCoverForWork = async (): Promise<string> => 'added';
    try {
      const res = await jsonRequest(app.baseUrl + '/api/work/' + seeded.workId + '/cover', 'POST', {});
      assert.equal(res.status, 200);
      assert.equal((res.body as { result?: string }).result, 'added');
      assert.match(res.text, /封面抓取完成/);
    } finally {
      (scannerModules as unknown as { fetchCoverForWork: unknown }).fetchCoverForWork = original;
    }
  });

  it('抓封面返回 skipped 时 200', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(1), title: 'MetaCoverSkip', duration: 1 });
    const original = scannerModules.fetchCoverForWork;
    (scannerModules as unknown as { fetchCoverForWork: unknown }).fetchCoverForWork = async (): Promise<string> => 'skipped';
    try {
      const res = await jsonRequest(app.baseUrl + '/api/work/' + seeded.workId + '/cover', 'POST', {});
      assert.equal(res.status, 200);
      assert.equal((res.body as { result?: string }).result, 'skipped');
    } finally {
      (scannerModules as unknown as { fetchCoverForWork: unknown }).fetchCoverForWork = original;
    }
  });

  it('fix-gbk 在 resolveWork 返回 null 时 500', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(1), title: 'MetaGbkNoLoc', duration: 1 });
    const original = registry.resolveWork;
    (registry as unknown as { resolveWork: unknown }).resolveWork = (): null => null;
    try {
      const res = await jsonRequest(app.baseUrl + '/api/work/fix/gbk/' + seeded.workId, 'POST', {});
      assert.equal(res.status, 500);
      assert.match(res.text, /找不到文件夹/);
    } finally {
      (registry as unknown as { resolveWork: unknown }).resolveWork = original;
    }
  });

  it('修复 GBK 时内部异常 500', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(1), title: 'MetaGbk', duration: 1 });
    const original = fsUtils.fixGBKShiftJISEncodingBug;
    (fsUtils as unknown as { fixGBKShiftJISEncodingBug: unknown }).fixGBKShiftJISEncodingBug = async (): Promise<void> => {
      throw new Error('gbk boom');
    };
    try {
      const res = await jsonRequest(app.baseUrl + '/api/work/fix/gbk/' + seeded.workId, 'POST', {});
      assert.equal(res.status, 500);
      assert.match(res.text, /修复乱码文件夹出现错误/);
    } finally {
      (fsUtils as unknown as { fixGBKShiftJISEncodingBug: unknown }).fixGBKShiftJISEncodingBug = original;
    }
  });

  it('fix-gbk 在只读远程库时 501', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(1), title: 'MetaGbkRemote', duration: 1 });
    const original = registry.requireLocalRoot;
    (registry as unknown as { requireLocalRoot: unknown }).requireLocalRoot = (): string => {
      const err = new Error('remote readonly');
      err.name = 'UnsupportedOnRemoteError';
      throw err;
    };
    try {
      const res = await jsonRequest(app.baseUrl + '/api/work/fix/gbk/' + seeded.workId, 'POST', {});
      assert.equal(res.status, 501);
      assert.equal((res.body as { remoteReadonly?: boolean }).remoteReadonly, true);
    } finally {
      (registry as unknown as { requireLocalRoot: unknown }).requireLocalRoot = original;
    }
  });

  it('删除作品时删封面异常只告警不失败', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(1), title: 'MetaDelete', duration: 1 });
    const original = fsUtils.deleteCoverImageFromDisk;
    (fsUtils as unknown as { deleteCoverImageFromDisk: unknown }).deleteCoverImageFromDisk = (): void => {
      throw new Error('cover delete boom');
    };
    try {
      const res = await jsonRequest(app.baseUrl + '/api/work/' + seeded.workId + '?deleteFiles=false', 'DELETE', {});
      assert.equal(res.status, 200);
      assert.equal((res.body as { success?: boolean }).success, true);
    } finally {
      (fsUtils as unknown as { deleteCoverImageFromDisk: unknown }).deleteCoverImageFromDisk = original;
    }
  });
});
