/**
 * audioProcessor 的 ffmpeg 分支：stub fluent-ffmpeg（替换 require.cache），
 * 覆盖转码成功/失败、loudnorm、ebur128 只读测量、电平统计与内部纯函数解析分支。
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

type AudioProcessorModule = typeof import('../../src/filesystem/audioProcessor');
type UtilsModule = typeof import('../../src/filesystem/utils');

const commands: FakeCommand[] = [];

class FakeCommand {
  handlers = new Map<string, Array<(...a: unknown[]) => void>>();
  inputOptionsValue: string[] | undefined;
  audioFiltersValue: string | undefined;
  formatValue: string | undefined;
  outputValue: string | undefined;
  audioBitrateValue: number | undefined;
  outputOptionsValue: unknown;
  complexFilterValue: unknown;
  runCount = 0;
  constructor(public source: string) {}
  inputOptions(o: string[]): this { this.inputOptionsValue = o; return this; }
  audioCodec(_v: string): this { return this; }
  format(f: string): this { this.formatValue = f; return this; }
  audioBitrate(b: number): this { this.audioBitrateValue = b; return this; }
  noVideo(): this { return this; }
  output(o: string): this { this.outputValue = o; return this; }
  outputOptions(o: unknown): this { this.outputOptionsValue = o; return this; }
  audioFilters(f: string): this { this.audioFiltersValue = f; return this; }
  complexFilter(f: unknown): this { this.complexFilterValue = f; return this; }
  on(ev: string, cb: (...a: unknown[]) => void): this {
    const arr = this.handlers.get(ev) || [];
    arr.push(cb);
    this.handlers.set(ev, arr);
    return this;
  }
  run(): void { this.runCount++; }
  emit(ev: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(ev) || []) cb(...args);
  }
}

const fakeFfmpeg = (source: string): FakeCommand => {
  const c = new FakeCommand(source);
  commands.push(c);
  return c;
};

let ap: AudioProcessorModule;
let utilsMod: UtilsModule;
let durationValue = 10;

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('audioProcessor ffmpeg 分支', () => {
  before(() => {
    const ffmpegPath = require.resolve('fluent-ffmpeg');
    const modPath = require.resolve('../../src/filesystem/audioProcessor');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    utilsMod = require('../../src/filesystem/utils');
    (require.cache as unknown as Record<string, unknown>)[ffmpegPath] = {
      id: ffmpegPath, filename: ffmpegPath, loaded: true, exports: fakeFfmpeg,
    };
    delete (require.cache as unknown as Record<string, unknown>)[modPath];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ap = require(modPath) as AudioProcessorModule;
    (utilsMod as unknown as { getAudioFileDuration: () => Promise<number> }).getAudioFileDuration =
      async () => durationValue;
  });
  after(() => {
    const ffmpegPath = require.resolve('fluent-ffmpeg');
    delete (require.cache as unknown as Record<string, unknown>)[ffmpegPath];
  });
  beforeEach(() => { commands.length = 0; durationValue = 10; });

  it('sourceInputOptions：本地无选项、http 重连、百度补 UA', () => {
    assert.deepEqual(ap.sourceInputOptions('/tmp/a.mp3'), []);
    const http = ap.sourceInputOptions('http://example.com/a.mp3');
    assert.ok(http.includes('-reconnect'));
    const baidu = ap.sourceInputOptions('https://d.pcs.baidu.com/a.mp3');
    const i = baidu.indexOf('-user_agent');
    assert.ok(i > -1);
    assert.equal(baidu[i + 1], 'pan.baidu.com');
  });

  it('genTranscodeTaskIdentifier：拼接 workId_hashIndex_bitRate', () => {
    assert.equal(ap.genTranscodeTaskIdentifier(12, 3, 128), '12_3_128');
  });

  it('timemarkToSeconds：正常与非法格式', () => {
    assert.equal(ap.timemarkToSeconds('01:02:03.5'), 3723.5);
    assert.ok(Number.isNaN(ap.timemarkToSeconds('1:2')));
    assert.ok(Number.isNaN(ap.timemarkToSeconds('a:b:c')));
  });

  it('parseEbur128Summary：True peak 优先、缺省回退 Sample peak、缺 I 抛错', () => {
    const full = [
      'Sample peak:',
      '  Peak: -12.3 dBFS',
      'True peak:',
      '  Peak: -10.1 dBFS',
      'I: -14.20 LUFS',
      'Threshold: -24.50 LUFS',
      'LRA: 6.30 LU',
    ].join('\n');
    const r = ap.parseEbur128Summary(full);
    assert.equal(r.input_i, '-14.20');
    assert.equal(r.input_tp, '-10.10');
    assert.equal(r.input_thresh, '-24.50');
    assert.equal(r.input_lra, '6.30');
    assert.equal(r.output_i, '');

    const onlySample = 'Sample peak:\nPeak: -20.5 dBFS\nI: -9.90 LUFS';
    const r2 = ap.parseEbur128Summary(onlySample);
    assert.equal(r2.input_tp, '-20.50');
    assert.equal(r2.input_thresh, '');
    assert.equal(r2.input_lra, '');

    assert.throws(() => ap.parseEbur128Summary('nothing'), /找不到 Integrated loudness/);
  });

  it('uniformSample：m>=n 返回副本，m<n 均匀取样', () => {
    const copy = ap.uniformSample([1, 2, 3], 5);
    assert.deepEqual(copy, [1, 2, 3]);
    assert.deepEqual(ap.uniformSample([0, 1, 2, 3, 4], 3), [0, 2, 4]);
  });

  it('convertAudioToM4a：成功、进度按 timemark 计算、无效 timemark 回退', async () => {
    const seen: Array<{ percent?: number }> = [];
    const p = ap.convertAudioToM4a('https://d.pcs.baidu.com/a.mp3', '/tmp/out.m4a', 96, (x) => seen.push(x));
    await tick();
    const cmd = commands[0];
    assert.equal(cmd.audioBitrateValue, 96);
    assert.equal(cmd.formatValue, 'ipod');
    assert.equal(cmd.outputValue, '/tmp/out.m4a');
    assert.ok((cmd.inputOptionsValue || []).includes('-reconnect'));
    assert.ok((cmd.inputOptionsValue || []).includes('-user_agent'));
    cmd.emit('progress', { timemark: '00:00:05.00' });
    cmd.emit('progress', { timemark: 'bad' });
    cmd.emit('end');
    await p;
    assert.equal(seen[0].percent, 50);
    assert.equal(seen[1].percent, undefined);
  });

  it('convertAudioToM4a：源时长无效时 percent 为 undefined', async () => {
    durationValue = NaN;
    const seen: Array<{ percent?: number }> = [];
    const p = ap.convertAudioToM4a('/tmp/a.mp3', '/tmp/o.m4a', 128, (x) => seen.push(x));
    await tick();
    commands[0].emit('progress', { timemark: '00:00:01.00' });
    commands[0].emit('end');
    await p;
    assert.equal(seen[0].percent, undefined);
  });

  it('convertAudioToM4a：ffmpeg error 时 reject', async () => {
    const p = ap.convertAudioToM4a('/tmp/a.mp3', '/tmp/o.m4a');
    await tick();
    commands[0].emit('error', new Error('transcode fail'));
    await assert.rejects(p, /transcode fail/);
  });

  it('calculateLUFS：解析 stderr JSON、解析失败、error', async () => {
    const p = ap.calculateLUFS('/tmp/a.mp3');
    const cmd = commands[0];
    cmd.emit('stderr', 'noise ');
    cmd.emit('stderr', '{"input_i":"-8.11"}');
    cmd.emit('end');
    assert.deepEqual(await p, { input_i: '-8.11' });

    const p2 = ap.calculateLUFS('/tmp/a.mp3');
    commands[1].emit('stderr', 'not json');
    commands[1].emit('end');
    await assert.rejects(p2, /解析失败/);

    const p3 = ap.calculateLUFS('/tmp/a.mp3');
    commands[2].emit('error', new Error('loudnorm boom'));
    await assert.rejects(p3, /loudnorm boom/);
  });

  it('calculateLUFSReadOnly：解析 ebur128、进度、无效时长与解析失败', async () => {
    const percents: number[] = [];
    const p = ap.calculateLUFSReadOnly('/tmp/a.mp3', { onProgress: (v) => percents.push(v) });
    await tick();
    const cmd = commands[0];
    cmd.emit('progress', { timemark: '00:00:02.00' });
    cmd.emit('progress', { timemark: 'x' });
    cmd.emit('stderr', 'I: -14.00 LUFS\nTrue peak:\nPeak: -10.00 dBFS\nLRA: 5.00 LU');
    cmd.emit('end');
    const r = (await p) as unknown as { input_i: string };
    assert.equal(r.input_i, '-14.00');
    assert.ok(percents.includes(20));

    // durationSec=0 且探测也拿不到时长 -> progress 直接返回
    durationValue = NaN;
    const p2 = ap.calculateLUFSReadOnly('/tmp/a.mp3', {
      durationSec: 0,
      onProgress: () => { throw new Error('不应上报进度'); },
    });
    await tick();
    commands[1].emit('progress', { timemark: '00:00:01.00' });
    commands[1].emit('stderr', 'I: -1.00 LUFS');
    commands[1].emit('end');
    await p2;

    const p3 = ap.calculateLUFSReadOnly('/tmp/a.mp3', { durationSec: 4, onProgress: () => {} });
    commands[2].emit('stderr', 'nope');
    commands[2].emit('end');
    await assert.rejects(p3, /解析失败/);

    const p4 = ap.calculateLUFSReadOnly('/tmp/a.mp3');
    commands[3].emit('error', new Error('ebur128 boom'));
    await assert.rejects(p4, /ebur128 boom/);
  });

  it('calculateLUFSReadOnly：true peak 失败时回退 peak=sample', async () => {
    const p = ap.calculateLUFSReadOnly('/tmp/a.mp3', { durationSec: 4 });
    await tick();
    assert.equal(commands.length, 1);
    assert.match(commands[0].audioFiltersValue ?? '', /peak=sample\+true/);

    commands[0].emit('error', new Error(
      'ffmpeg exited with code 1: Error reinitializing filters!\n' +
      'Failed to inject frame into filter network: Invalid argument\n' +
      'Conversion failed!',
    ));
    await tick();

    // 自动回退到 peak=sample 再跑一次
    assert.equal(commands.length, 2);
    assert.match(commands[1].audioFiltersValue ?? '', /peak=sample$/);
    commands[1].emit('stderr', 'Sample peak:\nPeak: -20.50 dBFS\nI: -9.90 LUFS');
    commands[1].emit('end');
    const r = (await p) as unknown as { input_i: string; input_tp: string };
    assert.equal(r.input_i, '-9.90');
    assert.equal(r.input_tp, '-20.50');
  });

  it('getAudioPeaks：解析点、忽略非 Parsed 行、inf 丢弃、>200 采样、error', async () => {
    const p = ap.getAudioPeaks('/tmp/a.mp3', 20);
    const cmd = commands[0];
    cmd.emit('stderr', 'irrelevant line');
    cmd.emit('stderr', 'Parsed_ametadata frame:0 pts:100 pts_time:1.50');
    cmd.emit('stderr', 'Parsed_ametadata lavfi.astats.Overall.Peak_level=-37.3');
    cmd.emit('end');
    assert.deepEqual(await p, [{ ptsTime: 1.5, peakLevel: -37.3 }]);

    // inf 电平被丢弃 -> 无有效点
    const p2 = ap.getAudioPeaks('/tmp/a.mp3');
    commands[1].emit('stderr', 'Parsed_ametadata frame:0 pts:0 pts_time:1.0');
    commands[1].emit('stderr', 'Parsed_ametadata lavfi.astats.Overall.Peak_level=inf');
    commands[1].emit('end');
    await assert.rejects(p2, /解析电平水平失败/);

    // 250 个点 -> 裁剪到 200
    const p3 = ap.getAudioPeaks('/tmp/a.mp3');
    for (let i = 0; i < 250; i++) {
      commands[2].emit('stderr', 'Parsed_ametadata frame:' + i + ' pts:' + i + ' pts_time:' + i);
      commands[2].emit('stderr', 'Parsed_ametadata lavfi.astats.Overall.Peak_level=-10.0');
    }
    commands[2].emit('end');
    const peaks = await p3;
    assert.equal(peaks.length, 200);

    const p4 = ap.getAudioPeaks('/tmp/a.mp3');
    commands[3].emit('error', new Error('astats boom'));
    await assert.rejects(p4, /astats boom/);
  });
});
