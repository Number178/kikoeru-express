/**
 * peaks-viewer.ts —— 用 peaks 数据生成一个可播放音频、可对照查看的 HTML 页面。
 *
 * 页面同时展示两套数据：
 *   1. 旧接口 getAudioPeaks 的 peakLevels（[{ptsTime, peakLevel}]，JSON 内联）；
 *   2. 方案 B 的 PCM 聚合波形（getAudioWaveform），以 KWAV 紧凑二进制 base64 内联，
 *      客户端解码后画 peak 包络 + rms 能量带，并展示两种格式的体积对比。
 *
 * 运行（无需 tsc）:
 *   npm run peaks:viewer -- scripts/out/1637033_2_320.peaks.json
 *   npm run peaks:viewer -- <音频文件> [--interval N]
 */

import fs from 'fs';
import path from 'path';

interface Peak {
  ptsTime: number;
  peakLevel: number;
}

interface PeaksData {
  source: string;
  frameInterval: number;
  generatedAt?: string;
  count?: number;
  durationSec?: number;
  minPeakLevel?: number;
  maxPeakLevel?: number;
  peaks: Peak[];
}

interface Options {
  input: string;
  interval: number;
  outDir: string;
  bucketDurationSec: number;
  help: boolean;
}

interface WaveformPayload {
  encoding: string;
  b64: string;
  bytes: number;
  buckets: number;
  durationSec: number;
  bucketDurationSec: number;
  sampleRate: number;
  channels: number;
  legacyPointCount: number;
}

const AUDIO_EXTS = ['.m4a', '.mp3', '.wav', '.flac', '.ogg', '.opus', '.aac', '.mka', '.mp4', '.webm'];

function usage(): void {
  console.log('用法: npm run peaks:viewer -- <peaks.json | 音频文件> [选项]');
  console.log('      node --require ./scripts/ts-runtime.js scripts/waveform/peaks-viewer.ts <输入> [选项]');
  console.log('');
  console.log('选项:');
  console.log('  -i, --interval <N>        输入是音频时 getAudioPeaks 的 frameInterval，默认 20');
  console.log('  -o, --outdir <DIR>        输出目录，默认 scripts/out');
  console.log('      --bucket-duration-sec <S>  方案 B 每桶固定时长（秒），默认 0.05（别名 --resolution）');
  console.log('      （采样率/声道数不再可传，一律以源文件为准）');
  console.log('  -h, --help');
}

function parseArgs(argv: string[]): Options {
  const options: Options = { input: '', interval: 20, outDir: '', bucketDurationSec: 0.05, help: false };
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '-i' || arg === '--interval') options.interval = parseInt(argv[++i], 10);
    else if (arg === '-o' || arg === '--outdir') options.outDir = argv[++i];
    else if (arg === '--bucket-duration-sec' || arg === '--resolution') options.bucketDurationSec = parseFloat(argv[++i]);
    else if (arg.startsWith('-')) throw new Error('未知参数: ' + arg);
    else positionals.push(arg);
  }
  if (positionals.length > 0) options.input = positionals[0];
  if (!Number.isFinite(options.interval) || options.interval < 1) throw new Error('--interval 必须是 >= 1 的整数');
  if (!Number.isFinite(options.bucketDurationSec) || options.bucketDurationSec <= 0) throw new Error('--bucket-duration-sec 必须是 > 0 的数字');
  return options;
}

function toUrlPath(relPath: string): string {
  return relPath.split(path.sep).map((seg) => encodeURIComponent(seg)).join('/');
}

function findDefaultInput(outDir: string, repoRoot: string): string | null {
  if (fs.existsSync(outDir)) {
    const jsons = fs.readdirSync(outDir).filter((n) => n.endsWith('.peaks.json')).sort();
    if (jsons.length > 0) return path.join(outDir, jsons[0]);
  }
  const transcode = path.join(repoRoot, 'sqlite', 'transcode');
  if (fs.existsSync(transcode)) {
    const audios = fs.readdirSync(transcode)
      .filter((n) => AUDIO_EXTS.includes(path.extname(n).toLowerCase()))
      .sort();
    if (audios.length > 0) return path.join(transcode, audios[0]);
  }
  return null;
}

function loadJson(inputPath: string): PeaksData {
  const parsed = JSON.parse(fs.readFileSync(inputPath, 'utf8')) as PeaksData;
  if (!Array.isArray(parsed.peaks)) throw new Error('JSON 里没有 peaks 数组: ' + inputPath);
  return parsed;
}

async function generateFromAudio(inputPath: string, interval: number): Promise<PeaksData> {
  const { getAudioPeaks } = require('../../src/filesystem/audioProcessor') as typeof import('../../src/filesystem/audioProcessor');
  const peaks = await getAudioPeaks(inputPath, interval);
  const levels = peaks.map((p) => p.peakLevel);
  return {
    source: inputPath,
    frameInterval: interval,
    generatedAt: new Date().toISOString(),
    count: peaks.length,
    durationSec: peaks.length > 0 ? peaks[peaks.length - 1].ptsTime : 0,
    minPeakLevel: levels.length > 0 ? Math.min.apply(null, levels) : 0,
    maxPeakLevel: levels.length > 0 ? Math.max.apply(null, levels) : 0,
    peaks,
  };
}

function baseNameOf(inputPath: string): string {
  const name = path.basename(inputPath);
  if (name.toLowerCase().endsWith('.peaks.json')) return name.slice(0, -'.peaks.json'.length);
  return name.slice(0, name.length - path.extname(name).length);
}

function formatKb(bytes: number): string {
  return (bytes / 1024).toFixed(2) + ' KB';
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const defaultOutDir = path.join(__dirname, 'out');
  let inputPath = options.input ? path.resolve(process.cwd(), options.input) : findDefaultInput(defaultOutDir, repoRoot);
  if (!inputPath) {
    usage();
    throw new Error('请传入一个 peaks.json 或音频文件');
  }
  if (!fs.existsSync(inputPath) || !fs.statSync(inputPath).isFile()) {
    throw new Error('输入文件不存在: ' + inputPath);
  }

  const isJson = path.extname(inputPath).toLowerCase() === '.json';
  const data = isJson ? loadJson(inputPath) : await generateFromAudio(inputPath, options.interval);

  const outDir = options.outDir ? path.resolve(process.cwd(), options.outDir) : defaultOutDir;
  fs.mkdirSync(outDir, { recursive: true });

  let audioSrc = '';
  const source = data.source || '';
  if (/^https?:\/\//i.test(source)) {
    audioSrc = source;
  } else if (source && fs.existsSync(source)) {
    audioSrc = toUrlPath(path.relative(outDir, source));
  } else if (!isJson) {
    audioSrc = toUrlPath(path.relative(outDir, inputPath));
  }

  const legacyJsonBytes = isJson ? fs.statSync(inputPath).size : Buffer.byteLength(JSON.stringify(data, null, 2));
  const legacyMinifiedBytes = Buffer.byteLength(JSON.stringify(data));

  // ── 方案 B：计算 PCM 聚合波形并编码成 KWAV 二进制 ──
  const waveformSource = source && (source.startsWith('http') || fs.existsSync(source)) ? source : (!isJson ? inputPath : '');
  let waveform: WaveformPayload | null = null;
  let waveformError = '';
  if (waveformSource) {
    try {
      const { getAudioWaveform } = require('../../src/filesystem/audioWaveform') as typeof import('../../src/filesystem/audioWaveform');
      const { encodeAudioWaveform } = require('../../src/filesystem/waveformCodec') as typeof import('../../src/filesystem/waveformCodec');
      const w = await getAudioWaveform(waveformSource, { bucketDurationSec: options.bucketDurationSec });
      const buf = encodeAudioWaveform(w);
      waveform = {
        encoding: 'KWAV/4',
        b64: buf.toString('base64'),
        bytes: buf.length,
        buckets: w.buckets,
        durationSec: w.durationSec,
        bucketDurationSec: w.bucketDurationSec,
        sampleRate: w.sampleRate,
        channels: w.channels,
        legacyPointCount: data.peaks.length,
      };
    } catch (e) {
      waveformError = (e as Error).message;
    }
  }

  const templatePath = path.join(__dirname, 'peaks-viewer.template.html');
  const template = fs.readFileSync(templatePath, 'utf8');

  const payload = Object.assign({}, data, {
    jsonPath: isJson ? inputPath : null,
    audioSrc,
    generatedAt: data.generatedAt || new Date().toISOString(),
    waveform,
    waveformError,
    legacyJsonBytes,
    legacyMinifiedBytes,
  });

  const json = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  const html = template.replace('__DATA_JSON__', () => json);
  const htmlPath = path.join(outDir, baseNameOf(inputPath) + '.viewer.html');
  fs.writeFileSync(htmlPath, html);

  console.log('[peaks-viewer] 数据来源 : ' + inputPath);
  console.log('[peaks-viewer] 音频文件 : ' + (source || '(未知)'));
  console.log('[peaks-viewer] 旧 peakLevels: ' + data.peaks.length + ' 点，JSON ' + formatKb(legacyJsonBytes) + '（压缩 ' + formatKb(legacyMinifiedBytes) + '）');
  if (waveform) {
    console.log('[peaks-viewer] 方案B 波形 : ' + waveform.channels + ' 声道，' + waveform.buckets + ' 桶，KWAV ' + formatKb(waveform.bytes) + '（base64 ' + formatKb(waveform.b64.length) + '）');
  } else if (waveformError) {
    console.log('[peaks-viewer] 方案B 波形 : 计算失败 - ' + waveformError);
  }
  console.log('[peaks-viewer] 已输出    : ' + htmlPath);
}

main().catch((error) => {
  console.error('[peaks-viewer] 失败: ' + (error && error.message ? error.message : error));
  process.exitCode = 1;
});
