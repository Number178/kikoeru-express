import express from 'express';
import fs from 'fs';
import path from 'path';
import { param } from 'express-validator';
import { EventEmitter } from 'events';
import { config } from '../config';
import { knex } from '../database/db';
import { calculateLUFSReadOnly, convertAudioToM4a, genTranscodeTaskIdentifier } from '../filesystem/audioProcessor';
import { getTrackRow, updateTrackLufs, updateTrackWaveform } from '../database/trackStore';
import type { TrackRow } from '../database/trackStore';
import {
  deleteOldTranscodeFiles,
  genTranscodeOutputPath,
  genTranscodeTempOutputPath,
  genWaveformPath,
  relativeWaveformPath,
} from '../filesystem/audioCache';
import { lightTaskQueue, heavyTaskQueue } from '../utils/TaskQueue';
import { ensureDir, supportedMediaExtList, parseSafeInt } from '../filesystem/utils';
import { resolveWork, toRootFolderRelPath } from '../filesystem/backend/registry';
import { getAudioWaveform, mergeAudioWaveform, DEFAULT_WAVEFORM_BUCKET_SEC } from '../filesystem/audioWaveform';
import type { AudioWaveform } from '../filesystem/audioWaveform';
import { encodeAudioWaveform, decodeAudioWaveform, WAVEFORM_VERSION } from '../filesystem/waveformCodec';
import { isValidRequest } from './utils/validate';

// ─────────────────────────────────────────────────────────────
// 通用任务状态管理
// 统一管理 waveform / loudnorm / transcode 等后台任务的状态、进度事件与终态保留策略。
// ─────────────────────────────────────────────────────────────
export type TaskState = 'queued' | 'running' | 'done' | 'failed';

export interface TaskInfo<TExtra = Record<string, unknown>> {
  state: TaskState;
  /** 0-100；拿不到源时长时为 0 */
  percent: number;
  error?: string;
  updatedAt: number;
  /** 任务自定义的附加数据（如转码的原始进度对象） */
  extra?: TExtra;
}

export interface TaskHandle<TExtra = Record<string, unknown>> {
  readonly key: string;
  info: TaskInfo<TExtra>;
  readonly emitter: EventEmitter;
  /** 结束后是否在注册表里保留 keepMs，供迟到的 stream_notify 订阅者读到终态 */
  readonly retained: boolean;
  /** 任务结果 Promise，供需要 await 的（旧）接口使用 */
  promise?: Promise<unknown>;
}

/**
 * 通用任务注册表。
 * - create/update/finish 维护状态并广播 emitter 的 'progress' 事件；
 * - retained 任务在终态后保留 keepMs，非 retained 任务终态后立即移除；
 * - 并发去重由调用方用 getActive() 配合完成。
 */
export class TaskRegistry<TExtra = Record<string, unknown>> {
  private readonly tasks = new Map<string, TaskHandle<TExtra>>();

  constructor(private readonly keepMs: number = 60 * 1000) {}

  get(key: string): TaskHandle<TExtra> | undefined {
    return this.tasks.get(key);
  }

  /** 正在进行（queued/running）的任务 */
  getActive(key: string): TaskHandle<TExtra> | undefined {
    const task = this.tasks.get(key);
    if (!task) return undefined;
    return task.info.state === 'queued' || task.info.state === 'running' ? task : undefined;
  }

  isActive(key: string): boolean {
    return this.getActive(key) !== undefined;
  }

  /** 登记一个新任务；调用方应先用 getActive 判断是否已有进行中的同类任务 */
  create(key: string, options: { retained?: boolean; extra?: TExtra; percent?: number } = {}): TaskHandle<TExtra> {
    const handle: TaskHandle<TExtra> = {
      key,
      retained: options.retained !== false,
      info: {
        state: 'queued',
        percent: options.percent ?? 0,
        updatedAt: Date.now(),
        extra: options.extra,
      },
      emitter: new EventEmitter(),
    };
    handle.emitter.setMaxListeners(0);
    this.tasks.set(key, handle);
    return handle;
  }

  /** 更新状态并广播进度事件 */
  update(
    handle: TaskHandle<TExtra>,
    patch: Partial<Pick<TaskInfo<TExtra>, 'state' | 'percent' | 'error' | 'extra'>>,
  ): TaskInfo<TExtra> {
    handle.info = { ...handle.info, ...patch, updatedAt: Date.now() };
    handle.emitter.emit('progress', handle.info);
    return handle.info;
  }

  /** 标记终态并广播；retained 任务延迟移除，非 retained 任务立即移除 */
  finish(
    handle: TaskHandle<TExtra>,
    patch: Partial<Pick<TaskInfo<TExtra>, 'state' | 'percent' | 'error' | 'extra'>>,
  ): TaskInfo<TExtra> {
    const info = this.update(handle, patch);
    if (handle.retained) {
      setTimeout(() => { if (this.tasks.get(handle.key) === handle) this.tasks.delete(handle.key); }, this.keepMs).unref?.();
    } else {
      this.remove(handle);
    }
    return info;
  }

  remove(handle: TaskHandle<TExtra>): void {
    if (this.tasks.get(handle.key) === handle) this.tasks.delete(handle.key);
  }
}

/** 转码任务附加数据：fluent-ffmpeg 原始进度对象 */
export interface TranscodeProgressObject {
  frames?: number;
  currentFps?: number;
  currentKbps?: number;
  targetSize?: number;
  timemark?: string;
  percent?: number;
}

export type TranscodeEvent = 'start' | 'progress';
export type TranscodeListener = (event: TranscodeEvent, params?: TranscodeProgressObject) => void;

// 三类任务的共享状态表
export const transcodeRegistry = new TaskRegistry<TranscodeProgressObject>();
export const loudnormRegistry = new TaskRegistry();
export const waveformRegistry = new TaskRegistry();

/** 任务 key：waveform / loudnorm 统用 "workId/seq" */
export function taskKey(workId: number, seq: number): string {
  return workId + '/' + seq;
}

// ─────────────────────────────────────────────────────────────
// transcode：底层工具函数
// ─────────────────────────────────────────────────────────────
// 最近失败的转码任务：进行中标记会被清理掉，但失败原因短暂保留，
// 便于等待该任务的请求快速拿到错误（而不是立刻再发起一次注定失败的重试）
const transcodeTaskFailures = new Map<string, { message: string; at: number }>();
const TRANSCODE_FAILURE_TTL_MS = 30 * 1000;

/** 等待其他转码任务的上限，避免上游异常导致请求被永久挂住 */
export const TRANSCODE_MAX_WAIT_MS = 15 * 60 * 1000;

function recordTranscodeFailure(identifier: string, message: string): void {
  const now = Date.now();
  for (const [key, value] of transcodeTaskFailures) {
    if (now - value.at > TRANSCODE_FAILURE_TTL_MS) transcodeTaskFailures.delete(key);
  }
  transcodeTaskFailures.set(identifier, { message, at: now });
}

export function getRecentTranscodeFailure(identifier: string): { message: string; at: number } | null {
  const failure = transcodeTaskFailures.get(identifier);
  if (!failure) return null;
  if (Date.now() - failure.at > TRANSCODE_FAILURE_TTL_MS) {
    transcodeTaskFailures.delete(identifier);
    return null;
  }
  return failure;
}

/**
 * 执行一次转码，或读取已有缓存（纯工具函数，不维护任务状态）。
 * readOnly 为 true 时只检查转码产物是否存在，不存在返回 null。
 * 进度通过 onEvent 上报：'start' 表示开始，'progress' 携带原始进度对象。
 */
export async function doTranscodeOrReadFromCache(
  workId: number,
  hashIndex: number,
  targetBitRate: number,
  readOnly = false,
  onEvent?: TranscodeListener,
): Promise<string | null> {
  const transcodeTaskIdentifier = genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  const work = await knex('t_work')
    .select('root_folder', 'dir')
    .where('id', '=', workId)
    .first();

  const loc = resolveWork(work);
  if (!loc) {
    throw new Error('找不到文件夹: "' + work.root_folder + '"，请尝试重启服务器或重新扫描.');
  }

  const trackRow = await getTrackRow(workId, hashIndex);
  if (!trackRow) {
    throw new Error('找不到 track: ' + workId + '/' + hashIndex);
  }
  // t_track.rel_path 相对作品目录；provider 需要相对媒体库根的路径
  const relPath = toRootFolderRelPath(loc, trackRow.rel_path);
  // ffmpeg/ffprobe 原生支持 http(s) 输入：本地库给绝对路径，远程库给签名直链
  const source = await loc.provider.resolveSource(relPath);
  if (!supportedMediaExtList.includes(trackRow.ext)) {
    throw new Error('Unsupported media type');
  }

  // 统一缓存目录：<audio_cache>/<番号>/transcode/<seq>_<bitrate>.m4a
  const transcodePath = genTranscodeOutputPath(config.audioCacheFolderDir, workId, hashIndex, targetBitRate);
  const transcodeTempPath = genTranscodeTempOutputPath(config.audioCacheFolderDir, workId);

  if (fs.existsSync(transcodePath)) {
    return transcodePath;
  }
  if (readOnly) {
    return null;
  }

  ensureDir(path.dirname(transcodeTempPath));

  onEvent?.('start');
  function onProgress(progressObj: TranscodeProgressObject) {
    onEvent?.('progress', progressObj);
  }

  try {
    await convertAudioToM4a(source, transcodeTempPath, targetBitRate, onProgress);
  } catch (err) {
    // 远程文件不可用（如网盘资源未就绪 / 直链失效）等异常：记录原因并清理临时文件
    recordTranscodeFailure(transcodeTaskIdentifier, err && (err as Error).message ? (err as Error).message : String(err));
    try {
      fs.rmSync(transcodeTempPath, { force: true });
    } catch {
      // 临时文件清理失败不影响主流程
    }
    throw err;
  }

  try {
    // 强制覆盖目标文件，由于 windows 系统可能会有冲突，加一个 try catch 保护
    fs.copyFileSync(transcodeTempPath, transcodePath);
  } catch (e) {
    console.log('trancode write file error: ', e);
  }

  fs.unlink(transcodeTempPath, (err) => {
    if (err) {
      console.error('delete temp transcode failed: ', err);
    }
  }); // 删除临时文件，不用同步等待，能删掉就行，有可能会报错，不用处理

  setTimeout(() => {
    deleteOldTranscodeFiles(config.audioCacheFolderDir, config.transcodeKeepCount);
  }, 1000 * 10); // 延时执行一次缓存清理

  if (!fs.existsSync(transcodePath)) {
    throw new Error('transcode final check error, output file not exist may due to some system error');
  }

  return transcodePath;
}

function transcodeEventUpdater(handle: TaskHandle<TranscodeProgressObject>): TranscodeListener {
  return (event, params) => {
    if (event === 'start') {
      transcodeRegistry.update(handle, { state: 'running', percent: 0, extra: { percent: 0 } });
      return;
    }
    const raw = Number(params?.percent);
    const percent = Number.isFinite(raw) ? Math.max(0, Math.min(99, Math.round(raw))) : handle.info.percent;
    transcodeRegistry.update(handle, { state: 'running', percent, extra: { ...(params ?? {}) } });
  };
}

/**
 * 旧接口语义：执行一次转码并登记「进行中」状态，结束后立即移除（不保留终态）。
 * 期间同 key 的其他请求可通过 transcodeRegistry.isActive 感知并等待。
 */
export async function runTranscodeTask(workId: number, hashIndex: number, targetBitRate: number): Promise<string | null> {
  const key = genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);
  const handle = transcodeRegistry.create(key, { retained: false, extra: { percent: 0 } });
  const promise = doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate, false, transcodeEventUpdater(handle));
  handle.promise = promise;
  try {
    const outputPath = await promise;
    transcodeRegistry.finish(handle, { state: 'done', percent: 100 });
    return outputPath;
  } catch (err) {
    transcodeRegistry.finish(handle, { state: 'failed', percent: 0, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

/**
 * 启动（或复用）该 track 的后台转码任务。并发同 track 只算一次（幂等）；不阻塞调用方。
 * 进度由 /task/transcode/stream_notify 订阅；终态保留一段时间供迟到订阅者读取。
 */
export function startTranscodeTask(workId: number, hashIndex: number, targetBitRate: number): TaskHandle<TranscodeProgressObject> {
  const key = genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);
  const existing = transcodeRegistry.getActive(key);
  if (existing) return existing;

  const handle = transcodeRegistry.create(key, { retained: true, extra: { percent: 0 } });
  handle.promise = doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate, false, transcodeEventUpdater(handle)).then(
    (outputPath): string | null => { transcodeRegistry.finish(handle, { state: 'done', percent: 100 }); return outputPath; },
    (err: Error): string | null => { transcodeRegistry.finish(handle, { state: 'failed', percent: 0, error: err && err.message ? err.message : String(err) }); return null; },
  );
  return handle;
}

// ─────────────────────────────────────────────────────────────
// loudnorm：计算 + 任务
// ─────────────────────────────────────────────────────────────
/** 整段 ebur128 只读统计，结果（input_i）落 t_track.lufs */
async function computeAndPersistLoudnorm(
  workId: number,
  seq: number,
  source: string,
  durationSec: number | undefined,
  onState: (patch: { state?: TaskState; percent?: number }) => void,
): Promise<{ loudnorm: unknown; peakLevels: Array<{ ptsTime: number; peakLevel: number }> }> {
  const result = await lightTaskQueue.add(() => {
    onState({ state: 'running', percent: 0 });
    return calculateLUFSReadOnly(source, {
      durationSec,
      onProgress: (percent) => onState({ state: 'running', percent }),
    });
  });
  // calculateLUFSReadOnly 实际 resolve 的是 loudnorm 同结构对象（类型上标注为 number）
  const loudnorm = result as unknown as { input_i?: string } & Record<string, unknown>;
  const lufsValue = Number(loudnorm && loudnorm.input_i);
  if (Number.isFinite(lufsValue)) {
    await updateTrackLufs(workId, seq, lufsValue);
  }
  return { loudnorm, peakLevels: [] };
}

/**
 * 启动（或复用）该 track 的后台 loudnorm 计算。并发同 track 只算一次；只维护状态，不阻塞请求。
 * 进度由 /task/loudnorm/stream_notify 订阅；promise 供旧的阻塞接口 await 取结果。
 */
export function startLoudnormTask(workId: number, seq: number, source: string, durationSec: number | undefined): TaskHandle {
  const key = taskKey(workId, seq);
  const existing = loudnormRegistry.getActive(key);
  if (existing) return existing;

  const handle = loudnormRegistry.create(key, { retained: true });
  const compute = computeAndPersistLoudnorm(workId, seq, source, durationSec, (patch) => loudnormRegistry.update(handle, patch));
  handle.promise = compute;
  void compute.then(
    () => loudnormRegistry.finish(handle, { state: 'done', percent: 100 }),
    (err: Error) => loudnormRegistry.finish(handle, { state: 'failed', percent: 0, error: err && err.message ? err.message : String(err) }),
  );
  return handle;
}

// ─────────────────────────────────────────────────────────────
// waveform：计算 + 任务（自 media.ts 迁移，纳入统一任务框架）
//   - 以原文件为准：ffprobe 读出源采样率/声道数/编码，按原始采样率、原始声道数解码聚合；
//   - 计算/存储永远是基准分辨率 DEFAULT_WAVEFORM_BUCKET_SEC=0.05s；
//     客户端可传 resolution（秒/桶，>=0.05s）请求更粗的数据，服务端在 0.05s 数据上合并返回；
//   - 远程库同样支持：结果落盘到 audio_cache/<番号>/waveform/<seq>.kwav，之后直接读盘。
// ─────────────────────────────────────────────────────────────
/** 服务端波形产物格式标识，随 codec 版本升级 */
const WAVEFORM_FORMAT = 'KWAV/' + WAVEFORM_VERSION;

/** 只返回 KWAV 紧凑二进制；解码所需元信息都在其 40 字节头里。 */
export function sendWaveform(res: express.Response, buffer: Buffer): void {
  res.setHeader('Content-Type', 'application/octet-stream');
  res.send(buffer);
}

/** 只读缓存：命中返回解码结果，未命中/读盘失败返回 null（不发起计算） */
export async function readCachedWaveform(workId: number, seq: number, wantFormat: string): Promise<{ buffer: Buffer; waveform: AudioWaveform } | null> {
  const row = await getTrackRow(workId, seq);
  if (!row || !row.waveform_path || row.waveform_format !== wantFormat) return null;
  const abs = path.join(config.audioCacheFolderDir, row.waveform_path);
  try {
    const buffer = fs.readFileSync(abs);
    return { buffer, waveform: decodeAudioWaveform(buffer) };
  } catch (e) {
    console.error('read persisted waveform failed: ', abs, e);
    return null;
  }
}

/** 轻量就绪判断：只查 DB 登记与文件是否存在，不解码整个文件。 */
export function hasCachedWaveform(row: TrackRow | null): boolean {
  if (!row || !row.waveform_path || row.waveform_format !== WAVEFORM_FORMAT) return false;
  const abs = path.join(config.audioCacheFolderDir, row.waveform_path);
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** 解码聚合 → 编码 → 原子落盘 → 登记 t_track */
async function computeAndPersistWaveform(workId: number, seq: number, source: string, wantFormat: string, onState: (patch: { state?: TaskState; percent?: number }) => void): Promise<{ buffer: Buffer; waveform: AudioWaveform }> {
  const waveform = await heavyTaskQueue.add(() => {
    onState({ state: 'running', percent: 0 });
    return getAudioWaveform(source, { onProgress: (percent) => onState({ state: 'running', percent }) });
  });
  const buffer = encodeAudioWaveform(waveform);
  try {
    const abs = genWaveformPath(config.audioCacheFolderDir, workId, seq);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + '.tmp';
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, abs);
    await updateTrackWaveform(workId, seq, relativeWaveformPath(workId, seq), wantFormat, waveform.bucketDurationSec);
  } catch (e) {
    console.error('persist waveform failed: ', e);
  }
  return { buffer, waveform };
}

/**
 * 启动（或复用）该 track 的后台波形计算。并发同 track 只算一次；只维护状态，不阻塞请求。
 * 进度由 /task/waveform/stream_notify 订阅。
 */
export function startWaveformTask(workId: number, seq: number, source: string, wantFormat: string): TaskHandle {
  const key = taskKey(workId, seq);
  const existing = waveformRegistry.getActive(key);
  if (existing) return existing;

  const handle = waveformRegistry.create(key, { retained: true });
  handle.promise = computeAndPersistWaveform(workId, seq, source, wantFormat, (patch) => waveformRegistry.update(handle, patch)).then(
    () => { waveformRegistry.finish(handle, { state: 'done', percent: 100 }); },
    (err: Error) => { waveformRegistry.finish(handle, { state: 'failed', percent: 0, error: err && err.message ? err.message : String(err) }); },
  );
  return handle;
}

// ─────────────────────────────────────────────────────────────
// 统一任务路由
//   GET  /task/:task/status/:id/:seq
//   POST /task/:task/start/:id/:seq
//   GET  /task/:task/stream_notify/:id/:seq
//   GET  /task/:task/result/:id/:seq
// 其中 :task ∈ { transcode, loudnorm, waveform }，内部按任务名分发到对应实现。
// 旧接口（media.ts 的 /transcode、/pre-transcode、/calculate/loudnorm 阻塞版）保持不变，
// 并与这里共用同一批 registry 做并发去重。
// ─────────────────────────────────────────────────────────────
export type MediaTaskName = 'transcode' | 'loudnorm' | 'waveform';

const MEDIA_TASK_NAMES: MediaTaskName[] = ['transcode', 'loudnorm', 'waveform'];

export function isMediaTaskName(value: string): value is MediaTaskName {
  return (MEDIA_TASK_NAMES as string[]).includes(value);
}

/** 路由层抛出的可预期错误：直接转成对应状态码与 JSON，而不是走全局 500。 */
class TaskRouteError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'TaskRouteError';
  }
}

interface TaskRouteContext {
  workId: number;
  seq: number;
  /** transcode 专用，其余任务忽略 */
  bitRate: number;
  trackRow: TrackRow;
  query: express.Request['query'];
}

/** 调度器实际用到的最小任务视图；避免把各任务的 TExtra 泛型带进统一适配器。 */
interface TaskInfoLike {
  state: TaskState;
  percent: number;
  error?: string;
  updatedAt: number;
  extra?: unknown;
}

interface TaskHandleLike {
  info: TaskInfoLike;
  emitter: EventEmitter;
  /** 任务结果 Promise；result 路由的阻塞等待基于它 */
  promise?: Promise<unknown>;
}

interface TaskRegistryLike {
  get(key: string): TaskHandleLike | undefined;
  getActive(key: string): TaskHandleLike | undefined;
}

/** 三类任务的统一适配器：路由只认识这套接口，具体任务各自实现。 */
interface TaskDescriptor {
  /** 该任务在当前参数下的 registry key */
  key(ctx: TaskRouteContext): string;
  /** 该任务的状态注册表（查找/去重） */
  registry: TaskRegistryLike;
  /** 产物是否已就绪（不触发计算、不解码大文件） */
  ready(ctx: TaskRouteContext): Promise<boolean>;
  /** 启动任务（幂等，由 registry 去重）；仅在未就绪时调用 */
  start(ctx: TaskRouteContext): Promise<{ handle: TaskHandleLike; alreadyRunning: boolean }>;
  /** status / SSE 的进度视图 */
  progress(info: TaskInfoLike, ctx: TaskRouteContext): unknown;
  /** 无进行中任务时 SSE 的兜底事件 */
  idleEvent(ctx: TaskRouteContext): Promise<unknown>;
  /** 下载最终产物；仅在 ready 为 true 时调用 */
  sendResult(ctx: TaskRouteContext, res: express.Response): Promise<void>;
}

/** 转码产物绝对路径 */
function transcodeOutputPath(ctx: TaskRouteContext): string {
  return genTranscodeOutputPath(config.audioCacheFolderDir, ctx.workId, ctx.seq, ctx.bitRate);
}

/** loudnorm / waveform 共用的源文件解析：本地库给绝对路径，远程库给签名直链 */
async function resolveSourcePath(ctx: TaskRouteContext): Promise<string> {
  const work = await knex('t_work')
    .select('root_folder', 'dir')
    .where('id', '=', ctx.workId)
    .first();
  const loc = resolveWork(work);
  if (!loc) {
    throw new TaskRouteError(500, '找不到文件夹: "' + (work ? work.root_folder : '') + '"，请尝试重启服务器或重新扫描.');
  }
  // t_track.rel_path 相对作品目录；provider 需要相对媒体库根的路径
  const rootRelPath = toRootFolderRelPath(loc, ctx.trackRow.rel_path);
  const localPath = loc.provider.getLocalPath(rootRelPath);
  return localPath || await loc.provider.resolveSource(rootRelPath);
}

const EMPTY_LOUDNORM = {
  input_i: '', input_tp: '', input_lra: '', input_thresh: '',
  output_i: '', output_tp: '', output_lra: '', output_thresh: '',
  normalization_type: '', target_offset: '',
};

/** 持久化的只有 input_i 标量，这里补齐为空字段以保持与旧 loudnorm 响应同形。 */
function loudnormPayload(lufs: number | string): { loudnorm: Record<string, string>; peakLevels: Array<{ ptsTime: number; peakLevel: number }> } {
  return {
    loudnorm: { ...EMPTY_LOUDNORM, input_i: Number(lufs).toFixed(2) },
    peakLevels: [],
  };
}

/** 客户端可选分辨率：计算/存储永远按基准 0.05s，更粗的请求在基准数据上合并 */
function normalizeWaveformResolution(query: express.Request['query']): number {
  let resolution = Number(query.resolution !== undefined ? query.resolution : query.bucketDurationSec);
  if (!Number.isFinite(resolution) || resolution <= 0) resolution = DEFAULT_WAVEFORM_BUCKET_SEC;
  if (resolution < DEFAULT_WAVEFORM_BUCKET_SEC) resolution = DEFAULT_WAVEFORM_BUCKET_SEC;
  if (resolution > 60) resolution = 60;
  return resolution;
}

const transcodeDescriptor: TaskDescriptor = {
  key: (ctx) => genTranscodeTaskIdentifier(ctx.workId, ctx.seq, ctx.bitRate),
  registry: transcodeRegistry,
  ready: async (ctx) => fs.existsSync(transcodeOutputPath(ctx)),
  start: async (ctx) => {
    const alreadyRunning = transcodeRegistry.isActive(genTranscodeTaskIdentifier(ctx.workId, ctx.seq, ctx.bitRate));
    const handle = startTranscodeTask(ctx.workId, ctx.seq, ctx.bitRate);
    return { handle, alreadyRunning };
  },
  progress: (info, ctx) => ({
    state: info.state,
    percent: info.percent,
    bitRate: ctx.bitRate,
    error: info.error,
    updatedAt: info.updatedAt,
  }),
  idleEvent: async (ctx) => (fs.existsSync(transcodeOutputPath(ctx)) ? { state: 'done', percent: 100 } : { state: 'idle', percent: 0 }),
  sendResult: async (ctx, res) => { res.sendFile(transcodeOutputPath(ctx)); },
};

const loudnormDescriptor: TaskDescriptor = {
  key: (ctx) => taskKey(ctx.workId, ctx.seq),
  registry: loudnormRegistry,
  ready: async (ctx) => ctx.trackRow.lufs !== null && ctx.trackRow.lufs !== undefined,
  start: async (ctx) => {
    const key = taskKey(ctx.workId, ctx.seq);
    const existing = loudnormRegistry.getActive(key);
    if (existing) return { handle: existing, alreadyRunning: true };
    const source = await resolveSourcePath(ctx);
    const durationSec = (ctx.trackRow.duration === null || ctx.trackRow.duration === undefined) ? undefined : Number(ctx.trackRow.duration);
    const handle = startLoudnormTask(ctx.workId, ctx.seq, source, durationSec);
    return { handle, alreadyRunning: false };
  },
  progress: (info) => info,
  idleEvent: async (ctx) => {
    const fresh = await getTrackRow(ctx.workId, ctx.seq);
    return fresh && fresh.lufs !== null && fresh.lufs !== undefined ? { state: 'done', percent: 100 } : { state: 'idle', percent: 0 };
  },
  sendResult: async (ctx, res) => { res.send(loudnormPayload(ctx.trackRow.lufs)); },
};

const waveformDescriptor: TaskDescriptor = {
  key: (ctx) => taskKey(ctx.workId, ctx.seq),
  registry: waveformRegistry,
  ready: async (ctx) => hasCachedWaveform(ctx.trackRow),
  start: async (ctx) => {
    const key = taskKey(ctx.workId, ctx.seq);
    const existing = waveformRegistry.getActive(key);
    if (existing) return { handle: existing, alreadyRunning: true };
    const source = await resolveSourcePath(ctx);
    const handle = startWaveformTask(ctx.workId, ctx.seq, source, WAVEFORM_FORMAT);
    return { handle, alreadyRunning: false };
  },
  progress: (info) => info,
  idleEvent: async (ctx) => {
    const cached = await readCachedWaveform(ctx.workId, ctx.seq, WAVEFORM_FORMAT);
    return cached ? { state: 'done', percent: 100 } : { state: 'idle', percent: 0 };
  },
  sendResult: async (ctx, res) => {
    const cached = await readCachedWaveform(ctx.workId, ctx.seq, WAVEFORM_FORMAT);
    if (!cached) throw new TaskRouteError(404, '波形结果不存在');
    const resolution = normalizeWaveformResolution(ctx.query);
    if (resolution > cached.waveform.bucketDurationSec) {
      sendWaveform(res, encodeAudioWaveform(mergeAudioWaveform(cached.waveform, resolution)));
    } else {
      sendWaveform(res, cached.buffer);
    }
  },
};

const TASK_DESCRIPTORS: Record<MediaTaskName, TaskDescriptor> = {
  transcode: transcodeDescriptor,
  loudnorm: loudnormDescriptor,
  waveform: waveformDescriptor,
};

/** 提取并校验 :task / :id / :seq，读取 track；未知任务与缺失 track 直接写响应并返回 null。 */
async function buildTaskContext(
  req: express.Request,
  res: express.Response,
): Promise<{ taskName: MediaTaskName; ctx: TaskRouteContext } | null> {
  const taskName = req.params.task;
  if (!isMediaTaskName(taskName)) {
    res.status(404).send({ error: '未知任务类型: ' + taskName });
    return null;
  }
  const workId = parseInt(req.params.id);
  const seq = parseInt(req.params.seq);
  // req.query 的值类型是联合类型，parseSafeInt 内部会做 typeof 校验，这里断言仅为过类型检查
  const bitRate = parseSafeInt(req.query.bitRate as string, 128);
  const trackRow = await getTrackRow(workId, seq);
  if (!trackRow) {
    res.status(404).send({ error: '找不到 track: ' + workId + '/' + seq });
    return null;
  }
  return { taskName, ctx: { workId, seq, bitRate, trackRow, query: req.query } };
}

function taskProgressView(descriptor: TaskDescriptor, info: TaskInfoLike, ctx: TaskRouteContext): unknown {
  return descriptor.progress(info, ctx);
}

/** 统一的 status 派生：进行中优先，其次产物就绪，再看失败终态。 */
function deriveTaskState(ready: boolean, active: TaskHandleLike | undefined, task: TaskHandleLike | undefined): TaskState | 'absent' {
  if (active) return active.info.state;
  if (ready) return 'done';
  if (task && task.info.state === 'failed') return 'failed';
  return 'absent';
}

function resultRetryPayload(taskName: MediaTaskName, ctx: TaskRouteContext, active: TaskHandleLike, view: unknown): Record<string, unknown> {
  let notifyUrl = '/api/media/task/' + taskName + '/stream_notify/' + ctx.workId + '/' + ctx.seq;
  if (taskName === 'transcode') notifyUrl += '?bitRate=' + ctx.bitRate;
  return {
    status: 'not_ready',
    task: taskName,
    workId: ctx.workId,
    seq: ctx.seq,
    state: active.info.state,
    progress: view,
    notifyUrl,
  };
}

/** SSE：订阅 registry 的进度直到终态；本身不发起计算。 */
function streamTaskProgress(req: express.Request, res: express.Response, descriptor: TaskDescriptor, ctx: TaskRouteContext, task: TaskHandleLike): void {
  let closed = false;
  const heartbeat = setInterval(() => { if (!closed) res.write(': keep-alive\n\n'); }, 15000);
  function cleanup(): void {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    task.emitter.removeListener('progress', onProgress);
    req.removeListener('close', cleanup);
  }
  function onProgress(info: TaskInfoLike): void {
    if (closed) return;
    res.write('data: ' + JSON.stringify(taskProgressView(descriptor, info, ctx)) + '\n\n');
    if (info.state === 'done' || info.state === 'failed') {
      cleanup();
      res.end();
    }
  }

  req.on('close', cleanup);
  task.emitter.on('progress', onProgress);
  // 先推一次当前状态（可能已经 running/done）
  onProgress(task.info);
}

// result 路由的可选阻塞等待参数
export const RESULT_WAIT_DEFAULT_MS = 15 * 60 * 1000;
export const RESULT_WAIT_MAX_MS = 60 * 60 * 1000;

function parseWaitFlag(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

/** ?wait=1（别名 ?blocking=1）时才阻塞等待 */
function wantsResultWait(query: express.Request['query']): boolean {
  return parseWaitFlag(query.wait) || parseWaitFlag(query.blocking);
}

/** ?waitMs=（别名 ?timeoutMs=），默认 15 分钟、上限 60 分钟 */
function parseResultWaitMs(query: express.Request['query']): number {
  const raw = query.waitMs !== undefined ? query.waitMs : query.timeoutMs;
  const parsed = parseSafeInt(raw as string, RESULT_WAIT_DEFAULT_MS);
  if (!Number.isFinite(parsed) || parsed <= 0) return RESULT_WAIT_DEFAULT_MS;
  return Math.min(parsed, RESULT_WAIT_MAX_MS);
}

/**
 * 等待进行中的任务结束（或超时），刷新 track 行后判断产物是否就绪。
 * 返回 ready=true 时调用方直接取产物；timedOut/error 分别对应超时与任务失败。
 */
async function waitForTaskResult(
  handle: TaskHandleLike,
  timeoutMs: number,
  reloadReady: () => Promise<boolean>,
): Promise<{ ready: boolean; timedOut: boolean; error?: string }> {
  let timedOut = false;
  let error: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const taskPromise: Promise<unknown> = handle.promise ?? Promise.resolve();
  const settled: Promise<void> = taskPromise.then(
    (): void => { /* 任务正常结束由 ready 判定 */ },
    (err: unknown): void => { error = err instanceof Error ? err.message : String(err); },
  );
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(); }, timeoutMs);
  });
  await Promise.race([settled, timeout]);
  if (timer) clearTimeout(timer);
  const ready = await reloadReady();
  return { ready, timedOut, error };
}

export function createMediaProcessRouter(): express.Router {
  const router = express.Router();

  // 查询任务状态：产物是否就绪、是否进行中、终态
  router.get('/task/:task/status/:id/:seq',
    param('id').isInt(),
    param('seq').isInt(),
    async (req, res, next) => {
      if (!isValidRequest(req, res)) return;
      try {
        const built = await buildTaskContext(req, res);
        if (!built) return;
        const { taskName, ctx } = built;
        const descriptor = TASK_DESCRIPTORS[taskName];
        const ready = await descriptor.ready(ctx);
        const key = descriptor.key(ctx);
        const active = descriptor.registry.getActive(key);
        const task = descriptor.registry.get(key);
        res.send({
          task: taskName,
          workId: ctx.workId,
          seq: ctx.seq,
          ...(taskName === 'transcode' ? { bitRate: ctx.bitRate } : {}),
          ready,
          active: Boolean(active),
          state: deriveTaskState(ready, active, task),
          progress: active ? taskProgressView(descriptor, active.info, ctx) : null,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // 发起任务：立即返回、幂等（已在跑 / 已就绪都不重复启动）
  router.post('/task/:task/start/:id/:seq',
    param('id').isInt(),
    param('seq').isInt(),
    async (req, res, next) => {
      if (!isValidRequest(req, res)) return;
      try {
        const built = await buildTaskContext(req, res);
        if (!built) return;
        const { taskName, ctx } = built;
        const descriptor = TASK_DESCRIPTORS[taskName];
        const base = {
          task: taskName,
          workId: ctx.workId,
          seq: ctx.seq,
          ...(taskName === 'transcode' ? { bitRate: ctx.bitRate } : {}),
        };
        if (await descriptor.ready(ctx)) {
          res.send({ ...base, status: 'ready', alreadyRunning: false, ready: true, active: false, state: 'done', progress: null });
          return;
        }
        const { handle, alreadyRunning } = await descriptor.start(ctx);
        res.send({
          ...base,
          status: 'started',
          alreadyRunning,
          ready: false,
          active: true,
          state: handle.info.state,
          progress: taskProgressView(descriptor, handle.info, ctx),
        });
      } catch (err) {
        if (err instanceof TaskRouteError) {
          res.status(err.status).send({ error: err.message });
          return;
        }
        next(err);
      }
    }
  );

  // 任务进度通知（SSE）。本身不发起计算，只订阅 registry 里的进度。
  router.get('/task/:task/stream_notify/:id/:seq',
    param('id').isInt(),
    param('seq').isInt(),
    async (req, res, next) => {
      if (!isValidRequest(req, res)) return;
      let built: { taskName: MediaTaskName; ctx: TaskRouteContext } | null;
      try {
        built = await buildTaskContext(req, res);
      } catch (err) {
        next(err);
        return;
      }
      if (!built) return;
      const { taskName, ctx } = built;
      const descriptor = TASK_DESCRIPTORS[taskName];

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const sendEvent = (data: unknown) => { res.write('data: ' + JSON.stringify(data) + '\n\n'); };

      const found = descriptor.registry.get(descriptor.key(ctx));
      // 没有进行中的任务：已完成（产物可读）就告知 done，否则告知 idle（本接口不启动任务）
      if (!found) {
        sendEvent(await descriptor.idleEvent(ctx));
        res.end();
        return;
      }
      streamTaskProgress(req, res, descriptor, ctx, found);
    }
  );

  // 下载最终产物：就绪直接返回；进行中 202 + notifyUrl；否则 404。
  // 可选 ?wait=1（别名 ?blocking=1）阻塞等待任务结束，?waitMs=（别名 ?timeoutMs=）设上限。
  router.get('/task/:task/result/:id/:seq',
    param('id').isInt(),
    param('seq').isInt(),
    async (req, res, next) => {
      if (!isValidRequest(req, res)) return;
      try {
        const built = await buildTaskContext(req, res);
        if (!built) return;
        const { taskName, ctx } = built;
        const descriptor = TASK_DESCRIPTORS[taskName];
        const key = descriptor.key(ctx);
        const ready = await descriptor.ready(ctx);
        if (ready) {
          await descriptor.sendResult(ctx, res);
          return;
        }
        const active = descriptor.registry.getActive(key);
        if (active) {
          // 可选阻塞等待：默认不阻塞，直接 202；带 ?wait=1 时等任务结束或超时
          if (wantsResultWait(ctx.query)) {
            const waitMs = parseResultWaitMs(ctx.query);
            const outcome = await waitForTaskResult(active, waitMs, async () => {
              const fresh = await getTrackRow(ctx.workId, ctx.seq);
              if (fresh) ctx.trackRow = fresh;
              return descriptor.ready(ctx);
            });
            if (outcome.ready) {
              await descriptor.sendResult(ctx, res);
              return;
            }
            if (outcome.timedOut) {
              res.setHeader('Retry-After', '1');
              res.status(503).send({
                ...resultRetryPayload(taskName, ctx, active, taskProgressView(descriptor, active.info, ctx)),
                error: '等待结果超时',
              });
              return;
            }
            const message = outcome.error || active.info.error || '任务已结束但结果不可用';
            res.status(500).send({ error: message, task: taskName, workId: ctx.workId, seq: ctx.seq, state: active.info.state });
            return;
          }
          res.setHeader('Retry-After', '1');
          res.status(202).send(resultRetryPayload(taskName, ctx, active, taskProgressView(descriptor, active.info, ctx)));
          return;
        }
        const task = descriptor.registry.get(key);
        res.status(404).send({
          error: '结果未就绪',
          task: taskName,
          workId: ctx.workId,
          seq: ctx.seq,
          state: task ? task.info.state : 'absent',
        });
      } catch (err) {
        if (err instanceof TaskRouteError) {
          res.status(err.status).send({ error: err.message });
          return;
        }
        next(err);
      }
    }
  );

  return router;
}
