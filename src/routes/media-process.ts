import express from 'express';
import fs from 'fs';
import path from 'path';
import { param } from 'express-validator';
import { EventEmitter } from 'events';
import { config } from '../config';
import * as db from '../database/db';
import * as audioProcessor from '../filesystem/audioProcessor';
import * as trackStore from '../database/trackStore';
import * as audioCache from '../filesystem/audioCache';
import { lightTaskQueue } from '../utils/TaskQueue';
import { ensureDir, supportedMediaExtList, parseSafeInt } from '../filesystem/utils';
import { resolveWork, toRootFolderRelPath } from '../filesystem/backend/registry';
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
  const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  const work = await db.knex('t_work')
    .select('root_folder', 'dir')
    .where('id', '=', workId)
    .first();

  const loc = resolveWork(work);
  if (!loc) {
    throw new Error('找不到文件夹: "' + work.root_folder + '"，请尝试重启服务器或重新扫描.');
  }

  const trackRow = await trackStore.getTrackRow(workId, hashIndex);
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
  const transcodePath = audioCache.genTranscodeOutputPath(config.audioCacheFolderDir, workId, hashIndex, targetBitRate);
  const transcodeTempPath = audioCache.genTranscodeTempOutputPath(config.audioCacheFolderDir, workId);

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
    await audioProcessor.convertAudioToM4a(source, transcodeTempPath, targetBitRate, onProgress);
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
    audioCache.deleteOldTranscodeFiles(config.audioCacheFolderDir, config.transcodeKeepCount);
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
  const key = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);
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
 * 进度由 /transcode/stream_notify 订阅；终态保留一段时间供迟到订阅者读取。
 */
export function startTranscodeTask(workId: number, hashIndex: number, targetBitRate: number): TaskHandle<TranscodeProgressObject> {
  const key = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);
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
    return audioProcessor.calculateLUFSReadOnly(source, {
      durationSec,
      onProgress: (percent) => onState({ state: 'running', percent }),
    });
  });
  // calculateLUFSReadOnly 实际 resolve 的是 loudnorm 同结构对象（类型上标注为 number）
  const loudnorm = result as unknown as { input_i?: string } & Record<string, unknown>;
  const lufsValue = Number(loudnorm && loudnorm.input_i);
  if (Number.isFinite(lufsValue)) {
    await trackStore.updateTrackLufs(workId, seq, lufsValue);
  }
  return { loudnorm, peakLevels: [] };
}

/**
 * 启动（或复用）该 track 的后台 loudnorm 计算。并发同 track 只算一次；只维护状态，不阻塞请求。
 * 进度由 /calculate/loudnorm/stream_notify 订阅；promise 供旧的阻塞接口 await 取结果。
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
// 新接口（不改动 media.ts 里旧接口的行为）：
//   transcode：GET /transcode/status/:id/:index、POST /transcode/start/:id/:index、
//              GET /transcode/stream_notify/:id/:index
//   loudnorm：GET /calculate/loudnorm/status/:id/:hash、POST /calculate/loudnorm/start/:id/:hash、
//             GET /calculate/loudnorm/stream_notify/:id/:hash
// ─────────────────────────────────────────────────────────────

/** 新接口里统一的转码进度视图（保持既有响应形状，带上 bitRate） */
function transcodeProgressView(handle: TaskHandle<TranscodeProgressObject>, bitRate: number): Record<string, unknown> {
  return {
    state: handle.info.state,
    percent: handle.info.percent,
    bitRate,
    error: handle.info.error,
    updatedAt: handle.info.updatedAt,
  };
}

export function createMediaProcessRouter(): express.Router {
  const router = express.Router();

  // 查询某 track 的转码状态：是否有产物、是否进行中、是否已完成
  router.get('/transcode/status/:id/:index',
    param('id').isInt(),
    param('index').isInt(),
    async (req, res, next) => {
      if (!isValidRequest(req, res)) return;
      const workId = parseInt(req.params.id);
      const hashIndex = parseInt(req.params.index);
      const targetBitRate = parseSafeInt(req.query.bitRate, 128);
      try {
        const trackRow = await trackStore.getTrackRow(workId, hashIndex);
        if (!trackRow) {
          res.status(404).send({ error: '找不到 track: ' + workId + '/' + hashIndex });
          return;
        }
        const key = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);
        const transcodePath = audioCache.genTranscodeOutputPath(config.audioCacheFolderDir, workId, hashIndex, targetBitRate);
        const ready = fs.existsSync(transcodePath);
        const active = transcodeRegistry.getActive(key);
        const task = transcodeRegistry.get(key);

        let state: TaskState | 'absent';
        if (active) state = active.info.state;
        else if (ready) state = 'done';
        else if (task && task.info.state === 'failed') state = 'failed';
        else state = 'absent';

        res.send({
          workId,
          seq: hashIndex,
          bitRate: targetBitRate,
          ready,
          transcoding: Boolean(active),
          state,
          progress: active ? transcodeProgressView(active, targetBitRate) : null,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // 发起转码：立即返回、幂等（已在转 / 已完成都不重复启动）
  router.post('/transcode/start/:id/:index',
    param('id').isInt(),
    param('index').isInt(),
    async (req, res, next) => {
      if (!isValidRequest(req, res)) return;
      const workId = parseInt(req.params.id);
      const hashIndex = parseInt(req.params.index);
      const targetBitRate = parseSafeInt(req.query.bitRate, 128);
      try {
        const trackRow = await trackStore.getTrackRow(workId, hashIndex);
        if (!trackRow) {
          res.status(404).send({ error: '找不到 track: ' + workId + '/' + hashIndex });
          return;
        }
        const key = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);
        const transcodePath = audioCache.genTranscodeOutputPath(config.audioCacheFolderDir, workId, hashIndex, targetBitRate);
        if (fs.existsSync(transcodePath)) {
          res.send({ status: 'ready', alreadyRunning: false, ready: true, transcoding: false, state: 'done', progress: null, workId, seq: hashIndex, bitRate: targetBitRate });
          return;
        }
        const alreadyRunning = Boolean(transcodeRegistry.getActive(key));
        const task = startTranscodeTask(workId, hashIndex, targetBitRate);
        res.send({
          status: 'started',
          alreadyRunning,
          ready: false,
          transcoding: true,
          state: task.info.state,
          progress: transcodeProgressView(task, targetBitRate),
          workId,
          seq: hashIndex,
          bitRate: targetBitRate,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // 转码进度通知（SSE）。本身不发起计算，只订阅 registry 里的进度。
  router.get('/transcode/stream_notify/:id/:index',
    param('id').isInt(),
    param('index').isInt(),
    async (req, res) => {
      if (!isValidRequest(req, res)) return;
      const workId = parseInt(req.params.id);
      const hashIndex = parseInt(req.params.index);
      const targetBitRate = parseSafeInt(req.query.bitRate, 128);

      const trackRow = await trackStore.getTrackRow(workId, hashIndex);
      if (!trackRow) {
        res.status(404).send({ error: '找不到 track: ' + workId + '/' + hashIndex });
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const sendEvent = (data: unknown) => { res.write('data: ' + JSON.stringify(data) + '\n\n'); };

      const key = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);
      const found = transcodeRegistry.get(key);
      // 没有进行中的任务：已完成（产物可读）就告知 done，否则告知 idle（本接口不启动转码）
      if (!found) {
        const ready = fs.existsSync(audioCache.genTranscodeOutputPath(config.audioCacheFolderDir, workId, hashIndex, targetBitRate));
        sendEvent(ready ? { state: 'done', percent: 100 } : { state: 'idle', percent: 0 });
        res.end();
        return;
      }
      const task: TaskHandle<TranscodeProgressObject> = found;

      let closed = false;
      const heartbeat = setInterval(() => { if (!closed) res.write(': keep-alive\n\n'); }, 15000);
      function cleanup(): void {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        task.emitter.removeListener('progress', onProgress);
        req.removeListener('close', cleanup);
      }
      function onProgress(info: TaskInfo<TranscodeProgressObject>): void {
        if (closed) return;
        sendEvent({ state: info.state, percent: info.percent, bitRate: targetBitRate, error: info.error, updatedAt: info.updatedAt });
        if (info.state === 'done' || info.state === 'failed') {
          cleanup();
          res.end();
        }
      }

      req.on('close', cleanup);
      task.emitter.on('progress', onProgress);
      onProgress(task.info);
    }
  );

  // loudnorm 计算进度通知（SSE）。本身不发起计算，只订阅 registry 里的进度。
  router.get('/calculate/loudnorm/stream_notify/:id/:hash',
    param('id').isInt(),
    param('hash').isInt(),
    async (req, res) => {
      if (!isValidRequest(req, res)) return;
      const workId = Number(req.params.id);
      const seq = Number(req.params.hash);

      const trackRow = await trackStore.getTrackRow(workId, seq);
      if (!trackRow) {
        res.status(404).send({ error: '找不到 track: ' + workId + '/' + seq });
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const sendEvent = (data: unknown) => { res.write('data: ' + JSON.stringify(data) + '\n\n'); };

      const found = loudnormRegistry.get(taskKey(workId, seq));
      // 没有进行中的任务：已有结果（t_track.lufs 可读）就告知 done，否则告知 idle（本接口不启动计算）
      if (!found) {
        const fresh = await trackStore.getTrackRow(workId, seq);
        sendEvent(fresh && fresh.lufs !== null && fresh.lufs !== undefined ? { state: 'done', percent: 100 } : { state: 'idle', percent: 0 });
        res.end();
        return;
      }
      const task: TaskHandle = found;

      let closed = false;
      const heartbeat = setInterval(() => { if (!closed) res.write(': keep-alive\n\n'); }, 15000);
      function cleanup(): void {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        task.emitter.removeListener('progress', onProgress);
        req.removeListener('close', cleanup);
      }
      function onProgress(info: TaskInfo): void {
        if (closed) return;
        sendEvent(info);
        if (info.state === 'done' || info.state === 'failed') {
          cleanup();
          res.end();
        }
      }

      req.on('close', cleanup);
      task.emitter.on('progress', onProgress);
      onProgress(task.info);
    }
  );

  // 查询某 track 的 loudnorm 状态：是否已有结果、是否正在计算、是否已完成
  router.get('/calculate/loudnorm/status/:id/:hash',
    param('id').isInt(),
    param('hash').isInt(),
    async (req, res, next) => {
      if (!isValidRequest(req, res)) return;
      const workId = Number(req.params.id);
      const seq = Number(req.params.hash);
      try {
        const trackRow = await trackStore.getTrackRow(workId, seq);
        if (!trackRow) {
          res.status(404).send({ error: '找不到 track: ' + workId + '/' + seq });
          return;
        }
        const ready = trackRow.lufs !== null && trackRow.lufs !== undefined;
        const task = loudnormRegistry.get(taskKey(workId, seq));
        const active = task && (task.info.state === 'queued' || task.info.state === 'running') ? task : null;

        let state: TaskState | 'absent';
        if (active) state = active.info.state;
        else if (ready) state = 'done';
        else if (task && task.info.state === 'failed') state = 'failed';
        else state = 'absent';

        res.send({
          workId,
          seq,
          ready,
          computing: Boolean(active),
          state,
          progress: active ? active.info : null,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // 发起该 track 的 loudnorm 计算：立即返回、幂等（已在算 / 已有结果都不重复启动）
  router.post('/calculate/loudnorm/start/:id/:hash',
    param('id').isInt(),
    param('hash').isInt(),
    async (req, res, next) => {
      if (!isValidRequest(req, res)) return;
      const workId = Number(req.params.id);
      const seq = Number(req.params.hash);
      try {
        const work = await db.knex('t_work')
          .select('root_folder', 'dir')
          .where('id', '=', workId)
          .first();

        const loc = resolveWork(work);
        if (!loc) {
          res.status(500).send({ error: '找不到文件夹: "' + work.root_folder + '"，请尝试重启服务器或重新扫描.' });
          return;
        }

        const trackRow = await trackStore.getTrackRow(workId, seq);
        if (!trackRow) {
          res.status(404).send({ error: '找不到 track: ' + workId + '/' + seq });
          return;
        }

        // 已有结果：直接返回 ready，不重复计算
        if (trackRow.lufs !== null && trackRow.lufs !== undefined) {
          res.send({ status: 'ready', alreadyRunning: false, ready: true, computing: false, state: 'done', progress: null, workId, seq });
          return;
        }

        // t_track.rel_path 相对作品目录；provider 需要相对媒体库根的路径
        const rootRelPath = toRootFolderRelPath(loc, trackRow.rel_path);
        // 本地库给绝对路径；远程库给签名直链，ffmpeg/ffprobe 原生支持 http(s) 输入
        const localPath = loc.provider.getLocalPath(rootRelPath);
        const source = localPath || await loc.provider.resolveSource(rootRelPath);
        const durationSec = (trackRow.duration === null || trackRow.duration === undefined) ? undefined : Number(trackRow.duration);

        const alreadyRunning = loudnormRegistry.isActive(taskKey(workId, seq));
        const task = startLoudnormTask(workId, seq, source, durationSec);
        res.send({
          status: 'started',
          alreadyRunning,
          ready: false,
          computing: true,
          state: task.info.state,
          progress: task.info,
          workId,
          seq,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
