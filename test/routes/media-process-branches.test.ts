/** media-process 的失败/边界分支：缺失 track、readOnly、不支持类型、SSE idle、ready 等。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson } from '../helpers/http';
import { collectSse, eventStates } from '../helpers/sse';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack, seedTrackRow } from '../helpers/db';
import { knex } from '../../src/database/db';
import { config } from '../../src/config';
import { genTranscodeOutputPath } from '../../src/filesystem/audioCache';
import { genTranscodeTaskIdentifier } from '../../src/filesystem/audioProcessor';
import { doTranscodeOrReadFromCache, getRecentTranscodeFailure } from '../../src/routes/media-process';
import * as registry from '../../src/filesystem/backend/registry';

const ffmpegAvailable = hasFfmpeg();

describe('media-process 分支', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });
  const media = () => app.baseUrl + '/api/media';

  it('doTranscodeOrReadFromCache：缺 track / readOnly / 不支持类型', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'DTC', duration: 2 });

    await assert.rejects(() => doTranscodeOrReadFromCache(seeded.workId, 99, 128), /找不到 track/);
    assert.equal(await doTranscodeOrReadFromCache(seeded.workId, 0, 999, true), null);

    fs.writeFileSync(path.join(path.dirname(fx.absPath), 'note.txt'), 'x');
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'note.txt', ext: '.txt', fileType: 'text', duration: null });
    await assert.rejects(() => doTranscodeOrReadFromCache(seeded.workId, 1, 128), /Unsupported media type/);
  });

  it('老接口转码失败会记录原因，重复请求 502', async () => {
    const ghost = await seedWorkWithTrack({
      workDir: 'ghost-tc-' + Date.now().toString(36),
      relPath: 'a.mp3',
      ext: '.mp3',
      duration: 1,
      title: 'GhostTranscode',
    });
    const first = await getJson(media() + '/transcode/' + ghost.workId + '/0');
    assert.equal(first.status, 500);
    assert.ok(getRecentTranscodeFailure(genTranscodeTaskIdentifier(ghost.workId, 0, 128)), '应记录失败原因');

    const second = await getJson(media() + '/transcode/' + ghost.workId + '/0');
    assert.equal(second.status, 502);
    assert.match((second.body as { error?: string }).error ?? '', /转码失败/);
  });

  it('doTranscodeOrReadFromCache：resolveWork 返回 null 时抛「找不到文件夹」', async () => {
    const fx = createSineWav(1);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'DTCNoLoc', duration: 1 });
    const original = registry.resolveWork;
    (registry as unknown as { resolveWork: unknown }).resolveWork = (): null => null;
    try {
      await assert.rejects(() => doTranscodeOrReadFromCache(seeded.workId, 0, 128), /找不到文件夹/);
    } finally {
      (registry as unknown as { resolveWork: unknown }).resolveWork = original;
    }
  });

  it('loudnorm / waveform start：resolveWork 返回 null 时 500', async () => {
    const fx = createSineWav(1);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'LnNoLoc', duration: 1 });
    const original = registry.resolveWork;
    (registry as unknown as { resolveWork: unknown }).resolveWork = (): null => null;
    try {
      assert.equal((await postJson(media() + '/task/loudnorm/start/' + seeded.workId + '/0')).status, 500);
      assert.equal((await postJson(media() + '/task/waveform/start/' + seeded.workId + '/0')).status, 500);
    } finally {
      (registry as unknown as { resolveWork: unknown }).resolveWork = original;
    }
  });

  it('转码失败记录会按 TTL 过期清理', async () => {
    const ghost1 = await seedWorkWithTrack({ workDir: 'ghost-tc1-' + Date.now().toString(36), relPath: 'a.mp3', ext: '.mp3', duration: 1, title: 'GhostTc1' });
    const id1 = genTranscodeTaskIdentifier(ghost1.workId, 0, 128);
    await getJson(media() + '/transcode/' + ghost1.workId + '/0');
    assert.ok(getRecentTranscodeFailure(id1), '第一笔失败应被记录');

    const realNow = Date.now();
    const originalNow = Date.now;
    try {
      Date.now = () => realNow + 31_000;
      const ghost2 = await seedWorkWithTrack({ workDir: 'ghost-tc2-' + Date.now().toString(36), relPath: 'b.mp3', ext: '.mp3', duration: 1, title: 'GhostTc2' });
      const id2 = genTranscodeTaskIdentifier(ghost2.workId, 0, 128);
      await getJson(media() + '/transcode/' + ghost2.workId + '/0');
      assert.equal(getRecentTranscodeFailure(id1), null, '过期条目应被清理');

      Date.now = () => realNow + 62_000;
      assert.equal(getRecentTranscodeFailure(id2), null, '过期条目返回 null 并删除');
    } finally {
      Date.now = originalNow;
    }
  });

  it('转码收尾异常：copy 失败 + unlink 报错 + 清理定时器立即执行', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'TcFinalize', duration: 2 });
    const out = genTranscodeOutputPath(config.audioCacheFolderDir, seeded.workId, 0, 128);
    fs.rmSync(out, { force: true });

    const origCopy = fs.copyFileSync;
    const origUnlink = fs.unlink;
    const origSetTimeout = global.setTimeout;
    (fs as unknown as { copyFileSync: unknown }).copyFileSync = (): never => { throw new Error('copy boom'); };
    (fs as unknown as { unlink: unknown }).unlink = (_p: unknown, cb: (e?: Error) => void): void => { cb(new Error('unlink boom')); };
    (global as unknown as { setTimeout: unknown }).setTimeout = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === 10000) { fn(...args); return 0; }
      return (origSetTimeout as unknown as (...a: unknown[]) => unknown)(fn, ms, ...args);
    };
    try {
      const res = await getJson(media() + '/transcode/' + seeded.workId + '/0');
      assert.ok(res.status >= 500, '收尾失败应返回错误');
    } finally {
      (fs as unknown as { copyFileSync: unknown }).copyFileSync = origCopy;
      (fs as unknown as { unlink: unknown }).unlink = origUnlink;
      (global as unknown as { setTimeout: unknown }).setTimeout = origSetTimeout;
    }
  });

  it('transcode start：未知 track 404；已有产物 ready', async () => {
    assert.equal((await postJson(media() + '/task/transcode/start/999999/0')).status, 404);

    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'TcReady', duration: 2 });
    const out = genTranscodeOutputPath(config.audioCacheFolderDir, seeded.workId, 0, 128);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, 'x');
    const res = await postJson(media() + '/task/transcode/start/' + seeded.workId + '/0?bitRate=128');
    assert.equal((res.body as { status?: string }).status, 'ready');
  });

  it('stream_notify 未知 track 404', async () => {
    assert.equal((await getJson(media() + '/task/transcode/stream_notify/999999/0')).status, 404);
    assert.equal((await getJson(media() + '/task/loudnorm/stream_notify/999999/0')).status, 404);
    assert.equal((await getJson(media() + '/task/waveform/stream_notify/999999/0')).status, 404);
  });

  it('transcode / loudnorm / waveform stream_notify 无任务时回 idle', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'IdleSse', duration: 2 });

    const tc = await collectSse(media() + '/task/transcode/stream_notify/' + seeded.workId + '/0', {
      timeoutMs: 10000,
      until: (evs) => eventStates(evs).length > 0,
    });
    assert.ok(eventStates(tc).includes('idle'), '无产物无任务应为 idle');

    const ln = await collectSse(media() + '/task/loudnorm/stream_notify/' + seeded.workId + '/0', {
      timeoutMs: 10000,
      until: (evs) => eventStates(evs).length > 0,
    });
    assert.ok(eventStates(ln).includes('idle'), '无 lufs 无任务应为 idle');

    const wf = await collectSse(media() + '/task/waveform/stream_notify/' + seeded.workId + '/0', {
      timeoutMs: 10000,
      until: (evs) => eventStates(evs).length > 0,
    });
    assert.ok(eventStates(wf).includes('idle'), '无缓存无任务应为 idle');
  });

  it('loudnorm status/start：404 与 ready 分支', async () => {
    assert.equal((await getJson(media() + '/task/loudnorm/status/999999/0')).status, 404);

    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'LnBranches', duration: 2 });
    assert.equal((await postJson(media() + '/task/loudnorm/start/' + seeded.workId + '/99')).status, 404);

    await knex('t_track').where({ work_id: seeded.workId, seq: 0 }).update({ lufs: -18.5 });
    const res = await postJson(media() + '/task/loudnorm/start/' + seeded.workId + '/0');
    assert.equal((res.body as { status?: string }).status, 'ready');

    // 统一入口先按 track 校验：未知 work 与未知 track 一样返回 404（resolveWork 为空的 500 分支由上一用例覆盖）
    assert.equal((await postJson(media() + '/task/loudnorm/start/999999/0')).status, 404);
  });
});
