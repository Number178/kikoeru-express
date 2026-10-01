/**
 * media 路由补充覆盖：resolveWork 返回空的 500 分支、check-lrc 的 AI/扩展名/srt 分支、
 * pre-transcode 的异常与已在转码分支、loudnorm 进行中任务分支、waveform 缓存损坏回退。
 * 通过替换 media-process / registry 的导出触发正常请求难以到达的分支。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { openlistMock } from '../helpers/openlistMock';
import { getJson, request, jsonRequest } from '../helpers/http';
import { collectSse, eventStates } from '../helpers/sse';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack, seedTrackRow } from '../helpers/db';
import { knex } from '../../src/database/db';
import { WAVEFORM_VERSION } from '../../src/filesystem/waveformCodec';
import * as registry from '../../src/filesystem/backend/registry';
import { initProviders } from '../../src/filesystem/backend/registry';
import { config } from '../../src/config';
import * as mediaProcess from '../../src/routes/media-process';
import * as utils from '../../src/filesystem/utils';
import * as trackStoreModule from '../../src/database/trackStore';

interface MutableRegistry { resolveWork: () => null }
interface MutableMediaProcess {
  TRANSCODE_MAX_WAIT_MS: number;
  doTranscodeOrReadFromCache: (...a: unknown[]) => Promise<unknown>;
  runTranscodeTask: (...a: unknown[]) => Promise<unknown>;
  startLoudnormTask: (...a: unknown[]) => unknown;
  transcodeRegistry: { getActive: (...a: unknown[]) => unknown; isActive: (...a: unknown[]) => boolean };
  loudnormRegistry: { getActive: (...a: unknown[]) => unknown };
}

const registryModule = registry as unknown as MutableRegistry;
const mp = mediaProcess as unknown as MutableMediaProcess;

describe('media 补充覆盖', { skip: hasFfmpeg() ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  let mock: MockServer;
  before(async () => { app = await startTestApp(); mock = await startMockServer(openlistMock); });
  after(async () => { await mock.close(); await app.close(); });

  it('resolveWork 返回空时各接口走 else/500 分支', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'LocNull', duration: 2 });
    const original = registryModule.resolveWork;
    registryModule.resolveWork = () => null;
    try {
      const base = app.baseUrl + '/api/media';
      assert.equal((await request(base + '/stream/' + seeded.workId + '/0')).status, 500);
      assert.equal((await request(base + '/download/' + seeded.workId + '/0')).status, 500);
      assert.equal((await getJson(base + '/query-lrc/' + seeded.workId + '/0')).status, 500);
      assert.equal((await getJson(base + '/fetch-lrc/' + seeded.workId + '/0/0')).status, 500);
      assert.equal((await jsonRequest(base + '/save-lrc/' + seeded.workId, 'POST', { writePath: 'a.vtt', lrc: [] })).status, 500);
      assert.equal((await getJson(base + '/check-lrc/' + seeded.workId + '/0')).status, 500);
      assert.equal((await getJson(base + '/calculate/loudnorm/' + seeded.workId + '/0')).status, 500);
      assert.equal((await request(base + '/task/waveform/start/' + seeded.workId + '/0', { method: 'POST' })).status, 500);
    } finally {
      registryModule.resolveWork = original;
    }
  });

  it('check-lrc 命中并读取 AI 歌词', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'CheckAi', duration: 2 });
    const lyricBase = app.baseUrl + '/api/lyric';
    const created = await jsonRequest(lyricBase + '/translate/' + seeded.workId + '/0', 'PUT', {});
    const taskId = (created.body as { id: number }).id;
    const acquired = await jsonRequest(lyricBase + '/translate/acquire', 'POST', { worker_name: 'w-check-ai' });
    const secret = (acquired.body as { secret: string }).secret;
    const finish = await jsonRequest(lyricBase + '/translate/finish', 'POST', {
      id: taskId, secret, success: true, lrc_content: '# ai\n[00:00.00]hello\n',
    });
    assert.equal(finish.status, 200);

    const res = await getJson(app.baseUrl + '/api/media/check-lrc/' + seeded.workId + '/0');
    assert.equal(res.status, 200);
    assert.equal((res.body as { result?: boolean }).result, true);
    assert.ok(Array.isArray((res.body as { lrc?: unknown[] }).lrc));
  });

  it('check-lrc 处理带音频扩展名的歌词文件名', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'CheckExt', duration: 2 });
    fs.writeFileSync(path.join(path.dirname(fx.absPath), 'track.mp3.lrc'), '[00:00.00]hello\n');
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'track.mp3.lrc', ext: '.lrc', fileType: 'text' });

    const res = await getJson(app.baseUrl + '/api/media/check-lrc/' + seeded.workId + '/0');
    assert.equal(res.status, 200);
    assert.equal((res.body as { result?: boolean }).result, true);
  });

  it('check-lrc 解析 srt 歌词', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'CheckSrt', duration: 2 });
    fs.writeFileSync(path.join(path.dirname(fx.absPath), 'track.srt'), '1\n00:00:00,000 --> 00:00:01,000\nhi\n');
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'track.srt', ext: '.srt', fileType: 'text' });

    const res = await getJson(app.baseUrl + '/api/media/check-lrc/' + seeded.workId + '/0');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray((res.body as { lrc?: unknown[] }).lrc));
  });

  it('pre-transcode：缓存读取抛错 / 已在转码 / 启动失败', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'PreTcPatch', duration: 2 });
    const base = app.baseUrl + '/api/media';
    const origCache = mp.doTranscodeOrReadFromCache;
    const origGetActive = mp.transcodeRegistry.getActive;
    const origRun = mp.runTranscodeTask;
    try {
      mp.doTranscodeOrReadFromCache = async () => { throw new Error('no file'); };
      const pre = await getJson(base + '/pre-transcode/' + seeded.workId + '/0?bitRate=96');
      assert.equal(pre.status, 200);
      assert.equal((pre.body as { ready?: boolean }).ready, false);

      mp.transcodeRegistry.getActive = () => ({ info: { percent: 10, extra: null } });
      const post = await request(base + '/pre-transcode/' + seeded.workId + '/0?bitRate=96', { method: 'POST' });
      assert.equal(post.status, 200);
      assert.equal((post.body as { alreadyTranscoding?: boolean }).alreadyTranscoding, true);

      mp.transcodeRegistry.getActive = () => undefined;
      mp.runTranscodeTask = async () => { throw new Error('transcode boom'); };
      const post2 = await request(base + '/pre-transcode/' + seeded.workId + '/0?bitRate=96', { method: 'POST' });
      assert.equal(post2.status, 200);
      assert.equal((post2.body as { alreadyTranscoding?: boolean }).alreadyTranscoding, false);
    } finally {
      mp.doTranscodeOrReadFromCache = origCache;
      mp.transcodeRegistry.getActive = origGetActive;
      mp.runTranscodeTask = origRun;
    }
  });

  it('loudnorm：已有进行中任务时等待后返回', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'LnActive', duration: 2 });
    const origGetActive = mp.loudnormRegistry.getActive;
    const origStart = mp.startLoudnormTask;
    try {
      mp.loudnormRegistry.getActive = () => ({ promise: Promise.resolve(), info: { percent: 50, extra: null } });
      mp.startLoudnormTask = () => ({ promise: Promise.resolve({ loudnorm: { input_i: '-1.00' }, peakLevels: [] }) });
      const res = await getJson(app.baseUrl + '/api/media/calculate/loudnorm/' + seeded.workId + '/0');
      assert.equal(res.status, 200);
    } finally {
      mp.loudnormRegistry.getActive = origGetActive;
      mp.startLoudnormTask = origStart;
    }
  });

  it('waveform：缓存文件损坏时回退为 idle', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'WfBadCache', duration: 2 });
    await knex('t_track')
      .where({ work_id: seeded.workId, seq: 0 })
      .update({ waveform_path: 'broken.kwav', waveform_format: 'KWAV/' + WAVEFORM_VERSION });

    const evs = await collectSse(app.baseUrl + '/api/media/task/waveform/stream_notify/' + seeded.workId + '/0', {
      timeoutMs: 10000,
      until: (e) => eventStates(e).length > 0,
    });
    assert.ok(eventStates(evs).includes('idle'));
  });

  it('transcode：等待中的转码任务超时返回 503', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'TcTimeout', duration: 2 });
    const origMax = mp.TRANSCODE_MAX_WAIT_MS;
    const origIsActive = mp.transcodeRegistry.isActive;
    const utilsModule = utils as unknown as { asleep: (ms: number) => Promise<void> };
    const origAsleep = utilsModule.asleep;
    try {
      mp.TRANSCODE_MAX_WAIT_MS = 1; // 第一次 0>=1 false，睡一次后 1000>=1 true → 503
      mp.transcodeRegistry.isActive = () => true;
      utilsModule.asleep = async () => {};
      const res = await getJson(app.baseUrl + '/api/media/transcode/' + seeded.workId + '/0?bitRate=96');
      assert.equal(res.status, 503);
    } finally {
      mp.TRANSCODE_MAX_WAIT_MS = origMax;
      mp.transcodeRegistry.isActive = origIsActive;
      utilsModule.asleep = origAsleep;
    }
  });

  it('loudnorm：等待中的任务完成后命中缓存', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'LnFresh', duration: 2 });
    const origGetActive = mp.loudnormRegistry.getActive;
    try {
      mp.loudnormRegistry.getActive = () => ({
        promise: (async () => { await knex('t_track').where({ work_id: seeded.workId, seq: 0 }).update({ lufs: -20 }); })(),
        info: { percent: 50, extra: null },
      });
      const res = await getJson(app.baseUrl + '/api/media/calculate/loudnorm/' + seeded.workId + '/0');
      assert.equal(res.status, 200);
      assert.equal((res.body as { loudnorm?: { input_i?: string } }).loudnorm?.input_i, '-20.00');
    } finally {
      mp.loudnormRegistry.getActive = origGetActive;
    }
  });

  it('loudnorm：计算启动抛错走 next(e) 返回 500', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'LnErr', duration: 2 });
    const origGetActive = mp.loudnormRegistry.getActive;
    const origStart = mp.startLoudnormTask;
    try {
      mp.loudnormRegistry.getActive = () => undefined;
      mp.startLoudnormTask = () => { throw new Error('ln boom'); };
      const res = await getJson(app.baseUrl + '/api/media/calculate/loudnorm/' + seeded.workId + '/0');
      assert.equal(res.status, 500);
    } finally {
      mp.loudnormRegistry.getActive = origGetActive;
      mp.startLoudnormTask = origStart;
    }
  });

  it('waveform：持久化失败被吞掉，任务仍以 done 结束', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'WfPersistFail', duration: 2 });
    const ts = trackStoreModule as unknown as { updateTrackWaveform: (...a: unknown[]) => Promise<void> };
    const original = ts.updateTrackWaveform;
    ts.updateTrackWaveform = async () => { throw new Error('persist boom'); };
    try {
      const media = app.baseUrl + '/api/media';
      const cold = await request(media + '/task/waveform/start/' + seeded.workId + '/0', { method: 'POST' });
      assert.equal(cold.status, 200);
      const events = await collectSse(media + '/task/waveform/stream_notify/' + seeded.workId + '/0', {
        until: (e) => eventStates(e).some((s) => s === 'done' || s === 'failed'),
        timeoutMs: 60000,
      });
      assert.ok(eventStates(events).includes('done'));
    } finally {
      ts.updateTrackWaveform = original;
    }
  });

  it('openlist：stream 文本走字符集分支、媒体与 download 302 直链', async () => {
    const olFolder = {
      name: 'ol-media-' + Date.now().toString(36),
      type: 'openlist' as const,
      url: mock.url,
      basePath: '/',
      username: 'u',
      password: 'p',
    };
    config.rootFolders.push(olFolder);
    await initProviders();
    try {
      // 媒体：resolveMedia → redirect（stream / download 各一次）
      const mediaWork = await seedWorkWithTrack({ workDir: 'RJ400001', relPath: 'a.mp3', ext: '.mp3', duration: 1, rootFolder: olFolder.name, title: 'OlStream' });
      const stream = await request(app.baseUrl + '/api/media/stream/' + mediaWork.workId + '/0', { redirect: 'manual' });
      assert.equal(stream.status, 302);
      assert.match(String(stream.headers.get('location')), /\/d\/a\.mp3$/);
      const download = await request(app.baseUrl + '/api/media/download/' + mediaWork.workId + '/0', { redirect: 'manual' });
      assert.equal(download.status, 302);
      assert.match(String(download.headers.get('location')), /\/d\/a\.mp3$/);

      // 文本：readFile + 字符集探测
      const textWork = await seedWorkWithTrack({ workDir: 'RJ400002', relPath: 'a.lrc', ext: '.lrc', duration: 1, rootFolder: olFolder.name, title: 'OlText' });
      const text = await request(app.baseUrl + '/api/media/stream/' + textWork.workId + '/0');
      assert.equal(text.status, 200);
      assert.match(text.text, /BINARY:a\.lrc/);
    } finally {
      config.rootFolders = config.rootFolders.filter((rf) => rf.name !== olFolder.name);
      await initProviders();
    }
  });

  it('fetch-lrc：非 lrc/srt/vtt 扩展名走默认分支', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'FetchTxt', duration: 2 });
    fs.writeFileSync(path.join(path.dirname(fx.absPath), 'note.txt'), 'hello');
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'note.txt', ext: '.txt', fileType: 'text' });

    const res = await getJson(app.baseUrl + '/api/media/fetch-lrc/' + seeded.workId + '/1/0');
    assert.equal(res.status, 200);
    assert.equal((res.body as { lyricExtension?: string }).lyricExtension, '.txt');
    assert.deepEqual((res.body as { lrc?: unknown[] }).lrc, []);
  });
});

