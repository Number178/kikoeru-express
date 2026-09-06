/**
 * LUFS 计算函数执行速度测试 demo（独立于服务器运行，只依赖 ffmpeg 与服务器编译产物 dist）。
 *
 * 一条命令:  cd bench && ./run.sh          (或直接  ./bench/run.sh)
 * 生成合成 WAV -> 依次调用注册表里的每个实现 -> 输出耗时与返回的响度值。
 *
 * 用法: node out/lufs-bench.js [时长(秒) ...] [--iter N] [--verbose] [--keep]
 *   时长       默认 "30 300"；每段时长对应一个测试音频文件。
 *   --iter N   每个(实现, 文件)重复 N 次，默认 1
 *   --verbose  打印实现内部日志(默认静默, 表格更清晰)
 *   --keep     保留生成的临时音频文件(os tmpdir)
 * 环境变量 FFMPEG_BIN 可覆盖 ffmpeg 路径。
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IMPLEMENTATIONS, LoudnormReport, LufsImplementation, serverModuleInfo } from './impls';

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg';

interface Options {
  durations: number[];
  iter: number;
  verbose: boolean;
  keep: boolean;
}

function usage(): void {
  console.log(`用法: node out/lufs-bench.js [时长(秒) ...] [--iter N] [--verbose] [--keep]
  时长       默认 "30 300"；每段时长生成一个合成 WAV 测试文件
  --iter N   每个(实现, 文件)重复 N 次取平均，默认 1
  --verbose  同时打印实现内部日志
  --keep     结束后保留临时音频文件（默认位于系统临时目录，自动清理）
示例:
  node out/lufs-bench.js
  node out/lufs-bench.js 30 300 1800 --iter 3 --verbose`);
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { durations: [], iter: 1, verbose: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--iter') { opts.iter = Math.max(1, parseInt(argv[++i] ?? '1', 10) || 1); }
    else if (a === '--verbose' || a === '-v') { opts.verbose = true; }
    else if (a === '--keep') { opts.keep = true; }
    else if (a === '-h' || a === '--help') { usage(); process.exit(0); }
    else {
      const d = parseFloat(a);
      if (!Number.isFinite(d) || d <= 0) throw new Error(`无法识别的参数: ${a}`);
      opts.durations.push(d);
    }
  }
  if (opts.durations.length === 0) opts.durations = [30, 300];
  opts.durations.sort((x, y) => x - y);
  return opts;
}

/** 静默捕获 console 全部输出，结束后可回放（用于压制实现内部的 ffmpeg 日志） */
function silentCollector() {
  const keys = ['log', 'warn', 'error', 'info', 'debug'] as const;
  const saved = new Map<string, (this: unknown, ...args: unknown[]) => void>();
  const captured: string[] = [];
  keys.forEach((k) => saved.set(k, (console as any)[k].bind(console)));
  return {
    start(): void {
      keys.forEach((k) => {
        (console as any)[k] = (...args: unknown[]) => captured.push(args.map(String).join(' '));
      });
    },
    stop(): string[] {
      keys.forEach((k) => { (console as any)[k] = saved.get(k); });
      return captured;
    },
  };
}

interface RunOutcome {
  ok: boolean;
  ms: number;
  report?: LoudnormReport;
  error?: string;
}

async function runOnce(impl: LufsImplementation, file: string, opts: Options): Promise<RunOutcome> {
  const sc = silentCollector();
  sc.start();
  const t0 = process.hrtime.bigint();
  let ok = false;
  let report: LoudnormReport | undefined;
  let error: string | undefined;
  try {
    report = await impl.run(file);
    ok = true;
  } catch (e) {
    error = e instanceof Error ? (e as Error).message : String(e);
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const logs = sc.stop();
  if (opts.verbose && logs.length > 0) {
    logs.slice(0, 200).forEach((l) => console.log('   | ' + l));
    if (logs.length > 200) console.log('   | ...(日志过多, 截断)');
  }
  return { ok, ms, report, error };
}

/** 生成一段指定时长的合成单声道 WAV(16bit/44.1kHz 正弦波) */
async function genTestWav(dir: string, name: string, durationSec: number): Promise<string> {
  const out = path.join(dir, name);
  await execFileAsync(FFMPEG, [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', String(durationSec), '-ac', '1', '-c:a', 'pcm_s16le', out,
  ]);
  return out;
}

function pad(s: string, w: number): string { return s.length >= w ? s : s + ' '.repeat(w - s.length); }

function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  const line = (cells: string[]) => cells.map((c, i) => pad(c, widths[i])).join('  ').trimEnd();
  console.log(line(headers));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  rows.forEach((r) => console.log(line(r)));
}

function fmtMs(ms: number): string { return ms.toFixed(0) + 'ms'; }

interface ImplAgg {
  impl: LufsImplementation;
  outcomes: RunOutcome[];
  avgMs: number;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  // 头部信息: ffmpeg 版本 + 被测代码来源
  const ffVer = (await execFileAsync(FFMPEG, ['-version'])).stdout.split('\n')[0] ?? FFMPEG;
  const sc0 = silentCollector();
  sc0.start();
  const modInfo = serverModuleInfo(); // require 服务器模块，静默掉 config 初始化日志
  sc0.stop();
  console.log('== LUFS 计算速度测试 ==');
  console.log('ffmpeg   : ' + ffVer);
  console.log('被测代码 : ' + modInfo.path + '  (编译于 ' + modInfo.mtime + ')');
  console.log('被测实现 : ' + IMPLEMENTATIONS.map((i) => i.id).join(', '));
  console.log('');

  // 生成测试音频(放在系统临时目录)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lufs-bench-'));
  const totals: { id: string; sumMs: number; n: number }[] = IMPLEMENTATIONS.map((i) => ({ id: i.id, sumMs: 0, n: 0 }));

  try {
    for (const dur of opts.durations) {
      const fname = 't' + (Number.isInteger(dur) ? dur : dur.toFixed(1)) + 's.wav';
      const file = await genTestWav(dir, fname, dur);
      console.log('───────────────────────────────────────────────────────────');
      console.log('测试音频: ' + file + '  (时长 ' + dur + 's, 44.1kHz/16bit 单声道)');

      const aggs: ImplAgg[] = [];
      for (const impl of IMPLEMENTATIONS) {
        const outcomes: RunOutcome[] = [];
        for (let i = 0; i < opts.iter; i++) outcomes.push(await runOnce(impl, file, opts));
        const okMs = outcomes.filter((o) => o.ok).map((o) => o.ms);
        const avgMs = okMs.length ? okMs.reduce((a, b) => a + b, 0) / okMs.length : NaN;
        aggs.push({ impl, outcomes, avgMs });
      }

      const baseline = aggs.find((a) => a.impl.id === 'calculateLUFS')?.avgMs ?? NaN;

      const headers = ['实现', ...aggs[0].outcomes.map((_, i) => 'iter#' + (i + 1) + '(ms)'), '平均(ms)', '相对', 'input_i / input_tp'];
      const rows: string[][] = [];
      for (const a of aggs) {
        const cells: string[] = [a.impl.id];
        a.outcomes.forEach((o) => cells.push(o.ok ? o.ms.toFixed(0) : '失败'));
        cells.push(Number.isFinite(a.avgMs) ? a.avgMs.toFixed(0) : '—');
        const rel = !Number.isFinite(a.avgMs) || !Number.isFinite(baseline) ? '—'
          : baseline / a.avgMs >= 0.999 && baseline / a.avgMs <= 1.001 ? '1.00x(基准)'
          : baseline > a.avgMs ? '快 ' + (baseline / a.avgMs).toFixed(2) + 'x'
          : '慢 ' + (a.avgMs / baseline).toFixed(2) + 'x';
        cells.push(rel);
        const r = a.outcomes.find((o) => o.ok)?.report;
        cells.push(r ? r.input_i + ' / ' + r.input_tp : '—');
        rows.push(cells);
      }
      printTable(headers, rows);

      // 失败明细
      for (const a of aggs) {
        const bad = a.outcomes.find((o) => !o.ok);
        if (bad) console.log('  [!] ' + a.impl.id + ' 失败: ' + bad.error);
      }
      // 结果一致性提醒: 新实现应与整段 loudnorm 参考值接近
      const ref = aggs.find((a) => a.impl.id === 'calculateLUFS');
      if (ref && ref.outcomes.some((o) => o.ok)) {
        const refI = parseFloat(ref.outcomes.find((o) => o.ok)!.report!.input_i);
        const others = aggs.filter((a) => a.impl.id !== 'calculateLUFS' && a.outcomes.some((o) => o.ok));
        for (const a of others) {
          const i = parseFloat(a.outcomes.find((o) => o.ok)!.report!.input_i);
          const diff = Math.abs(i - refI);
          console.log('  [对照] ' + a.impl.id + ' input_i=' + i.toFixed(2) + ' vs 整段参考 ' + refI.toFixed(2)
            + (diff < 1 ? '  (偏差 <1 LUFS, ok)' : '  (偏差 ' + diff.toFixed(2) + ' LUFS, 注意分段抽样的误差)'));
        }
      }
      console.log('');

      // 累计汇总
      aggs.forEach((a) => {
        const t = totals.find((x) => x.id === a.impl.id)!;
        if (Number.isFinite(a.avgMs)) { t.sumMs += a.avgMs; t.n++; }
      });
    }

    // 总耗时汇总
    console.log('───────────────────────────────────────────────────────────');
    console.log('总耗时汇总(各测试音频平均耗时相加):');
    const tRows = totals.filter((t) => t.n > 0).map((t) => {
      const baseT = totals.find((x) => x.id === 'calculateLUFS')!;
      const rel = baseT.sumMs && t.sumMs ? (t.sumMs / baseT.sumMs).toFixed(2) + 'x of ' + baseT.id : '—';
      return [t.id, fmtMs(t.sumMs), rel];
    });
    printTable(['实现', '累计', '对比'], tRows);
  } finally {
    if (!opts.keep) { fs.rmSync(dir, { recursive: true, force: true }); }
    else { console.log('(已保留临时目录: ' + dir + ')'); }
  }
}

main().catch((e) => { console.error('运行出错: ' + (e instanceof Error ? e.message : String(e))); process.exit(1); });
