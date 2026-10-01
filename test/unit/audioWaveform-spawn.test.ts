/**
 * audioWaveform 的 spawn/ffprobe 分支：stub child_process.spawn，覆盖 probeSource 的
 * 解析失败/非 0 退出/error，以及 getAudioWaveform 的 pending 拼接、奇数 byteOffset 拷贝、
 * 进度回调、abort（含已 aborted）、ffmpeg error/非 0 退出/空样本、频道上限与 http 选项。
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import childProcess from 'child_process';
import { getAudioWaveform, probeSource, mergeAudioWaveform, DEFAULT_WAVEFORM_BUCKET_SEC } from '../../src/filesystem/audioWaveform';
import type { AudioWaveform } from '../../src/filesystem/audioWaveform';

const spawned: FakeChild[] = [];
const spawnArgs: unknown[][] = [];

class FakeStream extends EventEmitter {}

class FakeChild extends EventEmitter {
  stdout = new FakeStream();
  stderr = new FakeStream();
  killed: string[] = [];
  kill(sig?: string): boolean { this.killed.push(sig || 'SIGTERM'); return true; }
}

const originalSpawn = childProcess.spawn;

function s16le(samples: number[]): Buffer {
  const b = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s))), i * 2));
  return b;
}

function probeJson(sampleRate: string | number, channels: string | number, duration?: string): Buffer {
  const format = duration === undefined ? {} : { duration };
  return Buffer.from(JSON.stringify({ streams: [{ sample_rate: String(sampleRate), channels: String(channels) }], format }));
}

describe('audioWaveform spawn 分支', () => {
  before(() => {
    (childProcess as unknown as { spawn: unknown }).spawn = (...args: unknown[]) => {
      spawnArgs.push(args);
      const c = new FakeChild();
      spawned.push(c);
      return c;
    };
  });
  after(() => {
    (childProcess as unknown as { spawn: unknown }).spawn = originalSpawn;
  });
  beforeEach(() => { spawned.length = 0; spawnArgs.length = 0; });

  it('mergeAudioWaveform：base<=0 时原样返回', () => {
    const wf = {
      durationSec: 1, sampleRate: 44100, channels: 1, buckets: 1,
      bucketDurationSec: 0, bucketSizeSamples: 1,
      peaks: [[-1]], rms: [[-1]], posPeaks: [[-1]], negPeaks: [[-1]],
    } as AudioWaveform;
    assert.equal(mergeAudioWaveform(wf, 0.1), wf);
    assert.equal(DEFAULT_WAVEFORM_BUCKET_SEC, 0.05);
  });

  it('probeSource：解析 JSON，http + baidupcs 自动带 UA', async () => {
    const p = probeSource('https://d.pcs.baidu.com/a.mp3');
    const args = spawnArgs[0][1] as string[];
    assert.ok(args.includes('-select_streams'));
    const i = args.indexOf('-user_agent');
    assert.ok(i > -1);
    assert.equal(args[i + 1], 'pan.baidu.com');
    spawned[0].stdout.emit('data', probeJson('48000', '2', '12.5'));
    spawned[0].emit('close', 0);
    assert.deepEqual(await p, { sampleRate: 48000, channels: 2, durationSec: 12.5 });
  });

  it('probeSource：缺 duration 记 0', async () => {
    const p = probeSource('/tmp/a.mp3');
    spawned[0].stdout.emit('data', probeJson('44100', '1'));
    spawned[0].emit('close', 0);
    const res = await p;
    assert.equal(res.sampleRate, 44100);
    assert.equal(res.durationSec, 0);
  });

  it('probeSource：非法 sample_rate 走解析失败', async () => {
    const p = probeSource('/tmp/a.mp3');
    spawned[0].stdout.emit('data', Buffer.from(JSON.stringify({ streams: [{ channels: '2' }] })));
    spawned[0].emit('close', 0);
    await assert.rejects(p, /ffprobe 解析失败/);
  });

  it('probeSource：非 0 退出带 stderr', async () => {
    const p = probeSource('/tmp/a.mp3');
    spawned[0].stderr.emit('data', Buffer.from('boom'));
    spawned[0].emit('close', 2);
    await assert.rejects(p, /ffprobe exited with code 2: boom/);
  });

  it('probeSource：spawn error reject', async () => {
    const p = probeSource('/tmp/a.mp3');
    spawned[0].emit('error', new Error('spawn fail'));
    await assert.rejects(p, /spawn fail/);
  });

  it('getAudioWaveform：解码、奇数 byteOffset 拷贝、频道上限 8 与 flush', async () => {
    const p = getAudioWaveform('/tmp/a.mp3', { sampleRate: 1000, channels: 16, bucketDurationSec: 0.005 });
    assert.equal(spawned.length, 1, '覆盖采样率/声道数时跳过 probe');
    const ff = spawned[0];
    const base = Buffer.alloc(8 * 5 * 2 + 1);
    for (let i = 0; i < base.length; i++) base[i] = (i * 7) & 0xff;
    ff.stdout.emit('data', base.subarray(1)); // byteOffset 为奇数 -> 走拷贝分支
    ff.emit('close', 0);
    const wf = await p;
    assert.equal(wf.channels, 8);
    assert.equal(wf.sampleRate, 1000);
    assert.equal(wf.buckets, 1);
    assert.equal(wf.bucketSizeSamples, 5);
    assert.equal(wf.peaks.length, 8);
  });

  it('getAudioWaveform：不足一帧的尾字节留到下一块（pending 拼接）', async () => {
    const p = getAudioWaveform('/tmp/a.mp3', { sampleRate: 8000, channels: 1, bucketDurationSec: 1 });
    const ff = spawned[0];
    ff.stdout.emit('data', Buffer.from([0x10, 0x27, 0x99])); // 1 帧 + 1 残留
    ff.stdout.emit('data', Buffer.from([0x20, 0x4e, 0x30, 0x75])); // 拼接后 2 帧 + 1 残留
    ff.emit('close', 0);
    const wf = await p;
    assert.equal(wf.buckets, 1, 'close 时残余帧会 flush');
    assert.ok(Math.abs(wf.durationSec - 3 / 8000) < 1e-9);
  });

  it('getAudioWaveform：按探测时长上报进度', async () => {
    const percents: number[] = [];
    const p = getAudioWaveform('/tmp/a.mp3', { onProgress: (v) => percents.push(v) });
    spawned[0].stdout.emit('data', probeJson('8000', '1', '1'));
    spawned[0].emit('close', 0);
    await new Promise((r) => setImmediate(r));
    const ff = spawned[1];
    assert.ok(ff, 'probe 后应 spawn ffmpeg');
    ff.stdout.emit('data', s16le(new Array(800).fill(1000)));
    ff.emit('close', 0);
    const wf = await p;
    assert.ok(percents.length >= 1);
    assert.equal(percents[0], 10);
    assert.equal(wf.buckets, 2);
  });

  it('getAudioWaveform：http 直链带 reconnect 与 baidupcs UA', async () => {
    const p = getAudioWaveform('https://d.pcs.baidu.com/a.mp3', { sampleRate: 8000, channels: 1, bucketDurationSec: 1 });
    const args = spawnArgs[0][1] as string[];
    assert.ok(args.includes('-reconnect'));
    const i = args.indexOf('-user_agent');
    assert.ok(i > -1);
    assert.equal(args[i + 1], 'pan.baidu.com');
    spawned[0].stdout.emit('data', s16le([1, 2]));
    spawned[0].emit('close', 0);
    await p;
  });

  it('getAudioWaveform：abort 后 kill 并 reject', async () => {
    const ac = new AbortController();
    const p = getAudioWaveform('/tmp/a.mp3', { sampleRate: 8000, channels: 1, signal: ac.signal });
    const ff = spawned[0];
    ac.abort();
    assert.deepEqual(ff.killed, ['SIGKILL']);
    ff.emit('close', 0);
    await assert.rejects(p, /getAudioWaveform aborted/);
  });

  it('getAudioWaveform：signal 已 aborted 立即 kill', async () => {
    const ac = new AbortController();
    ac.abort();
    const p = getAudioWaveform('/tmp/a.mp3', { sampleRate: 8000, channels: 1, signal: ac.signal });
    assert.deepEqual(spawned[0].killed, ['SIGKILL']);
    spawned[0].emit('close', 0);
    await assert.rejects(p, /getAudioWaveform aborted/);
  });

  it('getAudioWaveform：spawn error reject', async () => {
    const p = getAudioWaveform('/tmp/a.mp3', { sampleRate: 8000, channels: 1 });
    spawned[0].emit('error', new Error('ffmpeg boom'));
    await assert.rejects(p, /ffmpeg boom/);
  });

  it('getAudioWaveform：ffmpeg 非 0 退出带 stderr', async () => {
    const p = getAudioWaveform('/tmp/a.mp3', { sampleRate: 8000, channels: 1 });
    spawned[0].stderr.emit('data', Buffer.from('bad input'));
    spawned[0].emit('close', 1);
    await assert.rejects(p, /ffmpeg exited with code 1: bad input/);
  });

  it('getAudioWaveform：没有解码出样本时 reject', async () => {
    const p = getAudioWaveform('/tmp/a.mp3', { sampleRate: 8000, channels: 1 });
    spawned[0].emit('close', 0);
    await assert.rejects(p, /没有解码出任何音频样本/);
  });

  it('getAudioWaveform：abort 后的 data 事件被忽略', async () => {
    const ac = new AbortController();
    const p = getAudioWaveform('/tmp/a.mp3', { sampleRate: 8000, channels: 1, signal: ac.signal });
    ac.abort();
    spawned[0].stdout.emit('data', s16le([1, 2, 3, 4]));
    spawned[0].emit('close', 0);
    await assert.rejects(p, /aborted/);
  });
});
