/**
 * audioWaveform.ts —— 方案 B：如实按【原文件】解码并聚合波形数据。
 *
 * 设计原则（以原文件为准）:
 *   - 采样率：用源文件真实采样率，不做客户端指定的重采样；
 *   - 声道数：用源文件真实声道数，不做客户端指定的上混/下混；
 *   - 时间分辨率：服务端统一常量 bucketDurationSec（默认 0.05s），桶数 = ceil(时长/该值)；
 *   - 客户端如需更粗，自行对相邻桶做聚合（这是客户端的事）。
 *   由 ffprobe 先读出源文件的 sampleRate / channels / duration。
 *
 * 每桶统计（s 已归一化到 [-1,1]，每声道独立）:
 *   peak = max|s|            -> dBFS   对称包络
 *   rms  = sqrt(mean(s*s))    -> dBFS   能量带
 *   pos  = max(s, 0)          -> dBFS   正半周峰值
 *   neg  = max(-s, 0)         -> dBFS   负半周峰值
 *   静音线性值为 0，统一 clamp 到 -100 dBFS。100% 样本覆盖，无抽样。
 */

import { spawn } from 'child_process';
import { getSourceUserAgent } from './backend/sourceUserAgent';

export interface AudioWaveformOptions {
  /** 仅内部/测试用：覆盖分析采样率；正常应留空以使用源文件采样率。 */
  sampleRate?: number;
  /** 仅内部/测试用：覆盖声道数；正常应留空以使用源文件声道数。 */
  channels?: number;
  /** 每桶固定时长（秒），默认 0.05。 */
  bucketDurationSec?: number;
  /** 取消分析：abort 后杀 ffmpeg 并 reject。 */
  signal?: AbortSignal;
  /** 可选：上报解码进度（0-100，最大 99；真正完成以 Promise resolve 为准）。 */
  onProgress?: (percent: number) => void;
}

export interface AudioWaveform {
  /** 源文件时长（秒），由解码样本数 / 源采样率得到。 */
  durationSec: number;
  /** 源文件采样率（= 分析采样率，因为不做重采样）。 */
  sampleRate: number;
  /** 源文件声道数（= 输出声道数，因为不做混音）。 */
  channels: number;
  /** 桶数量。 */
  buckets: number;
  /** 每桶时长（秒）= bucketSizeSamples / sampleRate。 */
  bucketDurationSec: number;
  /** 每桶每声道样本数（帧数）。 */
  bucketSizeSamples: number;
  peaks: number[][];
  rms: number[][];
  posPeaks: number[][];
  negPeaks: number[][];
}

export interface SourceProbe {
  sampleRate: number;
  channels: number;
  durationSec: number;
}

export const DEFAULT_WAVEFORM_BUCKET_SEC = 0.05;
const DB_FLOOR = -100;
const MAX_CHANNELS = 8;

/** ffprobe 读取源文件真实属性（本地路径或 http(s) 直链；远程只读头）。 */
export function probeSource(inputPath: string): Promise<SourceProbe> {
  const userAgent = getSourceUserAgent(inputPath);
  return new Promise<SourceProbe>((resolve, reject) => {
    const args = [
      '-v', 'error',
      ...(userAgent ? ['-user_agent', userAgent] : []),
      '-select_streams', 'a:0',
      '-show_entries', 'stream=sample_rate,channels',
      '-show_entries', 'format=duration',
      '-of', 'json',
      inputPath,
    ];
    const child = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    if (child.stdout) child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    if (child.stderr) child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code: number | null) => {
      if (code !== 0) { reject(new Error('ffprobe exited with code ' + code + ': ' + err.trim())); return; }
      try {
        const parsed = JSON.parse(out);
        const stream = parsed.streams && parsed.streams[0];
        const sampleRate = parseInt(stream && stream.sample_rate, 10);
        const channels = parseInt(stream && stream.channels, 10);
        const durationSec = parseFloat(parsed.format && parsed.format.duration);
        if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error('invalid sample_rate');
        if (!Number.isFinite(channels) || channels <= 0) throw new Error('invalid channels');
        resolve({
          sampleRate,
          channels,
          durationSec: Number.isFinite(durationSec) ? durationSec : 0,
        });
      } catch (e) {
        reject(new Error('ffprobe 解析失败: ' + (e as Error).message + ' raw=' + out.slice(0, 200)));
      }
    });
  });
}

function toDb(linear: number): number {
  const db = 20 * Math.log10(Math.max(linear, 1e-12));
  return db < DB_FLOOR ? DB_FLOOR : db;
}

/**
 * 把基准分辨率的波形合并到更粗的分辨率（纯函数，不需要重新解码）。
 *
 * 计算与存储永远用基准分辨率 DEFAULT_WAVEFORM_BUCKET_SEC（0.05s）；
 * 客户端请求更粗的分辨率时，服务端读取 0.05s 数据合并返回。
 *
 * 合并规则（对每个目标桶覆盖的 k 个基准桶）:
 *   peak/pos/neg: 取最大值（dB 单调，等价于线性最大值）
 *   rms: 线性域能量平均再转回 dB（sqrt(mean(rms_linear^2))）
 * k = round(target / base)，因此目标分辨率会对齐到基准的整数倍；
 * target <= base 时原样返回（无法凭空造出更细的数据）。
 */
export function mergeAudioWaveform(waveform: AudioWaveform, targetBucketSec: number): AudioWaveform {
  const base = waveform.bucketDurationSec;
  if (!(targetBucketSec > base) || base <= 0) return waveform;
  const k = Math.max(1, Math.round(targetBucketSec / base));
  if (k <= 1) return waveform;

  const baseBuckets = waveform.buckets;
  const targetBuckets = Math.ceil(baseBuckets / k);
  const toLinear = (db: number): number => Math.pow(10, db / 20);

  const mergeMax = (src: number[][]): number[][] => {
    const out: number[][] = [];
    for (let c = 0; c < waveform.channels; c++) {
      const arr: number[] = [];
      for (let t = 0; t < targetBuckets; t++) {
        const s = t * k;
        const e = Math.min(s + k, baseBuckets);
        let m = DB_FLOOR;
        for (let i = s; i < e; i++) if (src[c][i] > m) m = src[c][i];
        arr.push(m);
      }
      out.push(arr);
    }
    return out;
  };

  const mergeRms = (src: number[][]): number[][] => {
    const out: number[][] = [];
    for (let c = 0; c < waveform.channels; c++) {
      const arr: number[] = [];
      for (let t = 0; t < targetBuckets; t++) {
        const s = t * k;
        const e = Math.min(s + k, baseBuckets);
        let sum = 0;
        let n = 0;
        for (let i = s; i < e; i++) {
          const lin = toLinear(src[c][i]);
          sum += lin * lin;
          n++;
        }
        arr.push(toDb(n > 0 ? Math.sqrt(sum / n) : 0));
      }
      out.push(arr);
    }
    return out;
  };

  return {
    durationSec: waveform.durationSec,
    sampleRate: waveform.sampleRate,
    channels: waveform.channels,
    buckets: targetBuckets,
    bucketDurationSec: k * base,
    bucketSizeSamples: k * waveform.bucketSizeSamples,
    peaks: mergeMax(waveform.peaks),
    rms: mergeRms(waveform.rms),
    posPeaks: mergeMax(waveform.posPeaks),
    negPeaks: mergeMax(waveform.negPeaks),
  };
}

export async function getAudioWaveform(inputPath: string, options: AudioWaveformOptions = {}): Promise<AudioWaveform> {
  const overrideRate = options.sampleRate && options.sampleRate > 0 ? Math.floor(options.sampleRate) : 0;
  const overrideChannels = options.channels && options.channels > 0 ? Math.floor(options.channels) : 0;

  let probed: SourceProbe | null = null;
  if (!overrideRate || !overrideChannels) {
    probed = await probeSource(inputPath);
  }

  const sampleRate = overrideRate || (probed as SourceProbe).sampleRate;
  let channels = overrideChannels || (probed as SourceProbe).channels;
  if (channels < 1) channels = 1;
  if (channels > MAX_CHANNELS) channels = MAX_CHANNELS;

  // 进度估算：以探测到的源时长为分母。调用方覆盖了采样率/声道数时会跳过探测，
  // 此时 expectedFrames=0，不产生进度回调（调用方只能看到 running 状态）。
  const expectedFrames = (probed && probed.durationSec > 0) ? Math.round(probed.durationSec * sampleRate) : 0;
  let lastProgressAt = 0;

  const requestedBucketSec = options.bucketDurationSec && options.bucketDurationSec > 0
    ? options.bucketDurationSec
    : DEFAULT_WAVEFORM_BUCKET_SEC;
  const bucketSizeSamples = Math.max(1, Math.round(sampleRate * requestedBucketSec));
  const bucketDurationSec = bucketSizeSamples / sampleRate;
  const frameBytes = channels * 2;

  // 远程直链补 UA + 连接层重试（与 audioProcessor.sourceInputOptions 一致）
  const options2: string[] = [];
  if (/^https?:\/\//i.test(inputPath)) {
    options2.push('-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
  }
  const ua = getSourceUserAgent(inputPath);
  if (ua) options2.push('-user_agent', ua);

  return new Promise<AudioWaveform>((resolve, reject) => {
    const args = [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      ...options2,
      '-i', inputPath,
      '-vn', '-ac', String(channels), '-ar', String(sampleRate), '-f', 's16le', '-',
    ];
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    const peaks: number[][] = [];
    const rms: number[][] = [];
    const posPeaks: number[][] = [];
    const negPeaks: number[][] = [];
    const curPeak: number[] = [];
    const curSumSq: number[] = [];
    const curPos: number[] = [];
    const curNeg: number[] = [];
    for (let c = 0; c < channels; c++) {
      peaks.push([]); rms.push([]); posPeaks.push([]); negPeaks.push([]);
      curPeak.push(0); curSumSq.push(0); curPos.push(0); curNeg.push(0);
    }
    let curFrames = 0;
    let totalFrames = 0;
    let pending: Buffer | null = null;
    let stderr = '';
    let aborted = false;
    let settled = false;

    const flushBucket = () => {
      for (let c = 0; c < channels; c++) {
        peaks[c].push(toDb(curPeak[c]));
        rms[c].push(toDb(curFrames > 0 ? Math.sqrt(curSumSq[c] / curFrames) : 0));
        posPeaks[c].push(toDb(curPos[c]));
        negPeaks[c].push(toDb(curNeg[c]));
        curPeak[c] = 0; curSumSq[c] = 0; curPos[c] = 0; curNeg[c] = 0;
      }
      curFrames = 0;
    };

    const processBuffer = (buf: Buffer) => {
      const usable = buf.length - (buf.length % frameBytes);
      let samples: Int16Array;
      if (buf.byteOffset % 2 === 0) {
        samples = new Int16Array(buf.buffer, buf.byteOffset, usable >> 1);
      } else {
        const copy = new ArrayBuffer(usable);
        new Uint8Array(copy).set(buf.subarray(0, usable));
        samples = new Int16Array(copy);
      }
      const frameCount = usable / frameBytes;
      let k = 0;
      for (let f = 0; f < frameCount; f++) {
        for (let c = 0; c < channels; c++) {
          const s = samples[k++] / 32768;
          const a = s < 0 ? -s : s;
          if (a > curPeak[c]) curPeak[c] = a;
          curSumSq[c] += s * s;
          if (s > curPos[c]) curPos[c] = s;
          const ns = -s;
          if (ns > curNeg[c]) curNeg[c] = ns;
        }
        curFrames++;
        totalFrames++;
        if (curFrames >= bucketSizeSamples) flushBucket();
      }
      if (options.onProgress && expectedFrames > 0) {
        const now = Date.now();
        if (now - lastProgressAt >= 250) {
          lastProgressAt = now;
          options.onProgress(Math.min(99, Math.floor(totalFrames / expectedFrames * 100)));
        }
      }
      pending = usable === buf.length ? null : Buffer.from(buf.subarray(usable));
    };

    if (child.stdout) {
      child.stdout.on('data', (chunk: Buffer) => {
        if (aborted) return;
        if (pending) processBuffer(Buffer.concat([pending, chunk]));
        else processBuffer(chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr.length > 8192) stderr = stderr.slice(-8192);
      });
    }

    const onAbort = () => { aborted = true; child.kill('SIGKILL'); };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err: Error) => { if (!settled) { settled = true; reject(err); } });

    child.on('close', (code: number | null) => {
      if (settled) return;
      settled = true;
      if (aborted) { reject(new Error('getAudioWaveform aborted')); return; }
      if (code !== 0) { reject(new Error('ffmpeg exited with code ' + code + ': ' + stderr.trim())); return; }
      if (curFrames > 0) flushBucket();
      if (totalFrames === 0) { reject(new Error('ffmpeg 没有解码出任何音频样本')); return; }

      resolve({
        durationSec: totalFrames / sampleRate,
        sampleRate,
        channels,
        buckets: peaks[0].length,
        bucketDurationSec,
        bucketSizeSamples,
        peaks,
        rms,
        posPeaks,
        negPeaks,
      });
    });
  });
}
