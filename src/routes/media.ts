import express from 'express';
const router = express.Router();
import { config } from '../config';
import * as db from '../database/db';
import { param } from 'express-validator';
import fs from 'fs';
import path from 'path';
import jschardet from 'jschardet';
import { getTrackList, supportedMediaExtList, audioLyricMatchLevel, formatSeconds, ensureDir, parseSafeInt, asleep, getTrackBySeq } from '../filesystem/utils';
import { joinFragments } from './utils/url';
import { resolveWork, resolveTrackPath, requireLocalRoot, toRootFolderRelPath } from '../filesystem/backend/registry';
import { isValidRequest } from './utils/validate';
import iconv from 'iconv-lite';
import { EventEmitter } from 'events';
import { parseLrc, parseSrtOrVtt } from '../filesystem/lyricParser';
import { AILyricTaskStatus } from '../common';
import * as audioProcessor from '../filesystem/audioProcessor';
import { heavyTaskQueue, lightTaskQueue } from '../utils/TaskQueue';
import * as trackStore from '../database/trackStore';
import * as audioCache from '../filesystem/audioCache';
import { getAudioWaveform, mergeAudioWaveform, DEFAULT_WAVEFORM_BUCKET_SEC } from '../filesystem/audioWaveform';
import type { AudioWaveform } from '../filesystem/audioWaveform';
import { encodeAudioWaveform, decodeAudioWaveform, WAVEFORM_VERSION } from '../filesystem/waveformCodec';

const supportedLyricExtensions = [".lrc", ".srt", ".vtt"];
const transcodeTaskStatus = new Map(); // 记录预转码文件请求，避免对同一个文件重复转码

// 最近失败的转码任务：进行中标记会被清理掉，但失败原因短暂保留，
// 便于等待该任务的请求快速拿到错误（而不是立刻再发起一次注定失败的重试）
const transcodeTaskFailures = new Map<string, { message: string; at: number }>();
const TRANSCODE_FAILURE_TTL_MS = 30 * 1000; // 30 秒
// 等待其他转码任务的上限，避免上游异常导致请求被永久挂住
const TRANSCODE_MAX_WAIT_MS = 15 * 60 * 1000; // 15 分钟

function recordTranscodeFailure(identifier: string, message: string) {
  // 顺带清理过期的失败记录，避免 Map 无限增长
  const now = Date.now();
  for (const [key, value] of transcodeTaskFailures) {
    if (now - value.at > TRANSCODE_FAILURE_TTL_MS) transcodeTaskFailures.delete(key);
  }
  transcodeTaskFailures.set(identifier, { message, at: now });
}

function getRecentTranscodeFailure(identifier: string): { message: string; at: number } | null {
  const failure = transcodeTaskFailures.get(identifier);
  if (!failure) return null;
  if (Date.now() - failure.at > TRANSCODE_FAILURE_TTL_MS) {
    transcodeTaskFailures.delete(identifier);
    return null;
  }
  return failure;
}

// GET (stream) a specific track from work folder
router.get('/stream/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  (req, res, next) => {
    if(!isValidRequest(req, res)) return;

    db.knex('t_work')
      .select('root_folder', 'dir')
      .where('id', '=', req.params.id)
      .first()
      .then((work) => {
        const loc = resolveWork(work);
        if (loc) {
          getTrackList(req.params.id, loc)
            .then(async (tracks) => {
              const track = getTrackBySeq(tracks, req.params.index);
              const relPath = resolveTrackPath(loc, track);
              const extName = path.extname(track.title).toLocaleLowerCase();
              const isTextFile = extName === '.txt' || extName === '.lrc';

              if (extName === '.flac') {
                // iOS不支持audio/x-flac
                res.setHeader('Content-Type', `audio/flac`);
              }

              const target = await loc.provider.resolveMedia(relPath, 'stream');

              if (target.type === 'redirect') {
                // 远程媒体库：文本/歌词文件需要本地读取做字符集探测，其余直接 302 到签名直链
                if (isTextFile) {
                  const fileBuffer = await loc.provider.readFile(relPath);
                  const charsetMatch = jschardet.detect(fileBuffer).encoding;
                  res.setHeader('Content-Type', `text/plain; charset=${charsetMatch || 'utf-8'}`);
                  res.send(iconv.decode(fileBuffer, charsetMatch));
                  return;
                }
                res.redirect(target.url);
                return;
              }

              // 本地媒体库：沿用原有逻辑（文本文件读内容做字符集探测）
              if (isTextFile) {
                const fileBuffer = fs.readFileSync(target.path);
                const charsetMatch = jschardet.detect(fileBuffer).encoding;
                if (charsetMatch) {
                  res.setHeader('Content-Type', `text/plain; charset=${charsetMatch}`);
                }
              }

              // Offload from express, 302 redirect to a virtual directory in a reverse proxy like Nginx
              // Only redirect media files, not including text files and lrcs because we need charset detection
              // so that the browser properly renders them
              if (config.offloadMedia && !isTextFile) {
                // Path controlled by config.offloadMedia and config.offloadStreamPath
                // By default: /media/stream/VoiceWork/RJ123456/subdirs/track.mp3
                // If the folder is deeper: /media/stream/VoiceWork/second/RJ123456/subdirs/track.mp3
                const baseUrl = config.offloadStreamPath;
                let offloadUrl = joinFragments(baseUrl, loc.rootFolderName, loc.workRelPath, track.subtitle || '', track.title);
                if (process.platform === 'win32') {
                  offloadUrl = offloadUrl.replace(/\\/g, '/');
                }

                res.redirect(offloadUrl);
              } else {
                // By default, serve file through express
                res.sendFile(target.path);
              }
            })
            .catch(err => next(err));
        } else {
          res.status(500).send({error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.`});
        }
      })
      .catch(err => next(err));
});

router.get('/download/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  (req, res, next) => {
    if(!isValidRequest(req, res)) return;

    db.knex('t_work')
      .select('root_folder', 'dir')
      .where('id', '=', req.params.id)
      .first()
      .then((work) => {
        const loc = resolveWork(work);
        if (loc) {
          getTrackList(req.params.id, loc)
            .then(async (tracks) => {
              const track = getTrackBySeq(tracks, req.params.index);
              const target = await loc.provider.resolveMedia(resolveTrackPath(loc, track), 'download');

              if (target.type === 'redirect') {
                // 远程媒体库：签名直链本身已带 Content-Disposition: attachment
                res.redirect(target.url);
                return;
              }

              // 本地媒体库：Offload from express, 302 redirect to a virtual directory in a reverse proxy like Nginx
              if (config.offloadMedia) {
                // Path controlled by config.offloadMedia and config.offloadDownloadPath
                // By default: /media/download/VoiceWork/RJ123456/subdirs/track.mp3
                // If the folder is deeper: /media/download/VoiceWork/second/RJ123456/subdirs/track.mp3
                const baseUrl = config.offloadDownloadPath;
                let offloadUrl = joinFragments(baseUrl, loc.rootFolderName, loc.workRelPath, track.subtitle || '', track.title);
                if (process.platform === 'win32') {
                  offloadUrl = offloadUrl.replace(/\\/g, '/');
                }

                // Note: you should set 'Content-Disposition: attachment' header in your reverse proxy for the download virtual directory
                // By default the directory is /media/download
                res.redirect(offloadUrl);
              } else {
                // By default, serve file through express
                res.download(target.path);
              }
            })
            .catch(err => next(err));
        } else {
          res.status(500).send({error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.`});
        }
      })
      .catch(err => next(err));
});

router.get('/query-lrc/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const track_index = req.params.index;

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      const tracks = await getTrackList(work_id, loc);
      const track = getTrackBySeq(tracks, track_index);
      // const fileLoc = loc.provider.getLocalPath(resolveTrackPath(loc, track));
      // const fileDir = path.join(rootFolder.path, work.dir, track.subtitle || '');

      console.log("[find-lrc]", track.subtitle, track.title);

      const lyricTracks = tracks.filter((track) => {
        const ext = path.extname(track.title).toLowerCase();
        return supportedLyricExtensions.includes(ext);
      }).map(track => ({
        title: track.title,
        subtitle: track.subtitle || '',
        hash: track.hash,
        ext: track.ext,
        isAI: false,
      }));
      console.log("[find-lrc] tracks: ", lyricTracks);

      const aiLrcTaskList = await db.getTranslateTasks(work_id, null, [AILyricTaskStatus.SUCCESS]);
      const aiLrcTrackList = aiLrcTaskList.map(task => {
        const pp = path.parse(task.audio_path);
        const mockExt = ".lrc";
        return {
          title: pp.base + mockExt, // ai歌词以lrc为扩展名
          subtitle: pp.dir,
          hash: `${task.id}`, // 将task的id从数字转换成string类型，对其标准track中hash的字符串类型，例如"333333/2"这样的普通track字符串
          ext: mockExt,
          isAI: true,
        };
      });

      const localAndAiTracks = lyricTracks.concat(aiLrcTrackList);

      const fileBasename = path.parse(track.title).name;
      console.log("[find-lrc] fileBasename: ", fileBasename, track.title);
      const matchedTracks = localAndAiTracks.map((lrcTrack) => {
        // 将歌词文件名处理一下，去掉扩展名，以及可能的音频扩展名，比如 testAudio.mp3.lrc 需要处理成 testAudio
        let lyricName = lrcTrack.title;
        lyricName = path.parse(lyricName).name; // 移除歌词扩展名

        // 尝试移除音频扩展名
        const p = path.parse(lyricName);
        if (supportedMediaExtList.includes(p.ext.toLowerCase())) {
          lyricName = p.name;
        }

        let matchLevel = audioLyricMatchLevel(fileBasename, lyricName);
        console.log("[find-lrc] ", fileBasename, lyricName, matchLevel);

        // 歌词和音频文件的文件夹路径不同的情况下，matchLeve稍微增加一点
        if (lrcTrack.subtitle != track.subtitle) {
          matchLevel += 0.5;
        }

        return Object.assign({ matchLevel }, lrcTrack);
      });

      // 根据匹配排名排序，越相似matchLeve越小
      // 负数表示完全不匹配的数据，负数的大小没有任何参考意义，仅有正数才有意义
      matchedTracks.sort((la, lb) => la.matchLevel - lb.matchLevel);
      console.log("[find-lrc] matchedTracks: ", matchedTracks);

      res.send({
        result: true,
        lyricList: matchedTracks,
      });
    } catch (err) {
      next(err);
    }
  }
);

// 根据query-lrc选择的歌词，返回对应的歌词内容
router.get('/fetch-lrc/:id/:hash/:ai',
  param('id').isInt(),
  param('hash').isInt(),
  param('ai').isInt(), // 是否是ai歌词，0 = false，1 = true
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const hash = req.params.hash; // hash可以表示歌词文件的hash，也可以是ai翻译歌词任务的id
    const is_ai_lyric = Number(req.params.ai) == 1;

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      let fileName = "";
      let fileBuffer: Buffer;
      if (is_ai_lyric) {
        // ai歌词（始终存放在服务器本地歌词目录）
        const lyricFolder = config.lyricFolderDir;
        fileName = path.join(lyricFolder, `${hash}.lrc`);
        fileBuffer = fs.readFileSync(fileName);
      } else {
        const tracks = await getTrackList(work_id, loc);
        const track = getTrackBySeq(tracks, hash);
        // 本地文件歌词：本地库与远程库统一经 provider 读取（远程库没有本地路径）
        fileName = track.title;
        fileBuffer = await loc.provider.readFile(resolveTrackPath(loc, track));
      }

      const charsetMatch = jschardet.detect(fileBuffer).encoding;
      const fileContent = iconv.decode(fileBuffer, charsetMatch);

      let lrc: Array<{ time: number; text: string; timeEnd?: number }> = [];
      let extension = path.extname(fileName);
      switch(extension) {
        case ".lrc": 
          lrc = parseLrc(fileContent);
          break;
        case ".srt":
        case ".vtt":
          lrc = parseSrtOrVtt(fileContent);
          break;
        default:
          break;
      }

      res.send({
        result: true,
        message: '找到歌词文件',
        hash,
        lyricExtension: extension,
        lrc: lrc,
      }); 
    } catch(e) {
      next(e);
    }
  }
);

router.post('/save-lrc/:id', 
  param('id').isInt(),
  async (req, res, next) => {
    const work_id = req.params.id;
    const writePath = req.body.writePath;
    const lyricLines = req.body.lrc;

    if (!writePath.endsWith(".vtt")) {
      res.status(500).send({ error: `只能保存vtt格式的歌词文件，当前保存路径格式无效${writePath}`});
      return;
    }

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      // 保存歌词会写入作品文件夹：远程只读媒体库不支持
      const absWorkDir = requireLocalRoot(loc, '保存歌词到作品文件夹');

      const absWritePath = path.join(absWorkDir, writePath);

      // json转换成vtt格式
      let vtt_content = "WEBVTT\n\n";
      for (let i = 0; i < lyricLines.length; ++i) {
        const oneLyric = lyricLines[i];
        const startMillis = oneLyric.time;
        let endMills = oneLyric.timeEnd >= 0 ? oneLyric.timeEnd : null;
        if (endMills === null) {
          if (i === lyricLines.length - 1) {
            endMills = startMillis + 60 * 1000 * 3600 * 3600;  // 加上一个很长的时间作为末尾
          } else {
            endMills = lyricLines[i + 1].time - 1; // 以下一句歌词的开始时间作为结尾
          }
        }

        const startTs = formatSeconds(startMillis / 1000, true);
        const endTs = formatSeconds(endMills / 1000, true);
        vtt_content += `${startTs} --> ${endTs}\n${oneLyric.text}\n\n`;
      }

      fs.writeFileSync(absWritePath, vtt_content);

      res.send({
        result: true,
      });
    } catch(e) {
      next(e);
    }
  }
);

router.get('/check-lrc/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const track_index = req.params.index;

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      const tracks = await getTrackList(work_id, loc);
      const track = getTrackBySeq(tracks, track_index);
      // const fileLoc = loc.provider.getLocalPath(resolveTrackPath(loc, track));
      // const fileDir = path.join(rootFolder.path, work.dir, track.subtitle || '');

      console.log("[find-lrc]", track.subtitle, track.title);

      const lyricTracks = tracks.filter((track) => {
        const ext = path.extname(track.title).toLowerCase();
        return supportedLyricExtensions.includes(ext);
      }).map(track => ({
        title: track.title,
        subtitle: track.subtitle || '',
        hash: track.hash,
        ext: track.ext,
        isAI: false,
      }));
      console.log("[find-lrc] tracks: ", lyricTracks);

      const aiLrcTaskList = await db.getTranslateTasks(work_id, null, [AILyricTaskStatus.SUCCESS]);
      const aiLrcTrackList = aiLrcTaskList.map(task => {
        const pp = path.parse(task.audio_path);
        const mockExt = ".lrc";
        return {
          title: pp.base + mockExt, // ai歌词以lrc为扩展名
          subtitle: pp.dir,
          hash: `${task.id}`, // 将task的id从数字转换成string类型，对其标准track中hash的字符串类型，例如"333333/2"这样的普通track字符串
          ext: mockExt,
          isAI: true,
        };
      });

      const localAndAiTracks = lyricTracks.concat(aiLrcTrackList);

      const fileBasename = path.parse(track.title).name;
      console.log("[find-lrc] fileBasename: ", fileBasename, track.title);
      const matchedTracks = localAndAiTracks.map((lrcTrack) => {
        // 将歌词文件名处理一下，去掉扩展名，以及可能的音频扩展名，比如 testAudio.mp3.lrc 需要处理成 testAudio
        let lyricName = lrcTrack.title;
        lyricName = path.parse(lyricName).name; // 移除歌词扩展名

        // 尝试移除音频扩展名
        const p = path.parse(lyricName);
        if (supportedMediaExtList.includes(p.ext.toLowerCase())) {
          lyricName = p.name;
        }

        let matchLevel = audioLyricMatchLevel(fileBasename, lyricName);
        console.log("[find-lrc] ", fileBasename, lyricName, matchLevel);

        // 歌词和音频文件的文件夹路径不同的情况下，matchLeve稍微增加一点，增加分离度
        if (lrcTrack.subtitle != track.subtitle) {
          matchLevel += 0.5;
        }

        return Object.assign({ matchLevel }, lrcTrack);
      })
      .filter((lrcTrack) => lrcTrack.matchLevel >= 0);

      // 根据匹配排名排序，越相似matchLeve越小
      matchedTracks.sort((la, lb) => la.matchLevel - lb.matchLevel);
      console.log("[find-lrc] matchedTracks: ", matchedTracks);

      if (matchedTracks.length == 0) {
        res.send({ result: false, message: '不存在歌词文件', hash: '' });
        return;
      }

      // 找到最匹配的歌词文件，尝试读取内容并直接返回
      const bestLrcTrack = matchedTracks[0];

      let fileName = "";
      let fileBuffer: Buffer;
      if (bestLrcTrack.isAI) {
        // ai歌词（始终存放在服务器本地歌词目录）
        const lyricFolder = config.lyricFolderDir;
        fileName = path.join(lyricFolder, `${bestLrcTrack.hash}.lrc`);
        fileBuffer = fs.readFileSync(fileName);
      } else {
        // 本地文件歌词：本地库与远程库统一经 provider 读取（远程库没有本地路径）
        fileName = bestLrcTrack.title;
        fileBuffer = await loc.provider.readFile(resolveTrackPath(loc, bestLrcTrack));
      }
      const charsetMatch = jschardet.detect(fileBuffer).encoding;
      const fileContent = iconv.decode(fileBuffer, charsetMatch);

      let lrc: Array<{ time: number; text: string; timeEnd?: number }> = [];
      switch(bestLrcTrack.ext) {
        case ".lrc": 
          lrc = parseLrc(fileContent);
          break;
        case ".srt":
        case ".vtt":
          lrc = parseSrtOrVtt(fileContent);
          break;
        default:
          break;
      }

      res.send({
        result: true,
        message: '找到歌词文件',
        hash: bestLrcTrack.hash,
        lyricExtension: path.extname(bestLrcTrack.title).toLowerCase(),
        lrc: lrc,
      });

    } catch (err) {
      next(err);
    }
  });

// 服务器转码的通用处理逻辑
// 如果对应文件的转码任务尚未完成，则立即开始转码，转码结束后返回，返回转码输出文件路径，
//    如果已经转码完成，则立即返回转码输出文件路径
// 本文件不负责处理
// 返回一个可以被发送的本地文件路径
// 如果readOnly == true，标识仅检查转码文件是否存在，如果存在，返回转码文件的路径，如果不存在，则抛异常
async function doTranscodeOrReadFromCache(workId: number, hashIndex: number, targetBitRate: number, readOnly=false) {
  const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  const work = await db.knex('t_work')
    .select('root_folder', 'dir')
    .where('id', '=', workId)
    .first();

  const loc = resolveWork(work);
  if (!loc) {
    throw new Error(`找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.`);
  }

  const trackRow = await trackStore.getTrackRow(workId, hashIndex);
  if (!trackRow) {
    throw new Error(`找不到 track: ${workId}/${hashIndex}`);
  }
  // t_track.rel_path 相对作品目录；provider 需要相对媒体库根的路径
  const relPath = toRootFolderRelPath(loc, trackRow.rel_path);
  // ffmpeg/ffprobe 原生支持 http(s) 输入：本地库给绝对路径，远程库给签名直链
  const source = await loc.provider.resolveSource(relPath);
  if (!supportedMediaExtList.includes(trackRow.ext)) {
    throw new Error(`Unsupported media type`);
  }

  // 统一缓存目录：<audio_cache>/<番号>/transcode/<seq>_<bitrate>.m4a
  const transcodePath = audioCache.genTranscodeOutputPath(config.audioCacheFolderDir, workId, hashIndex, targetBitRate);
  const transcodeTempPath = audioCache.genTranscodeTempOutputPath(config.audioCacheFolderDir, workId);

  const transcodeResultAlreadyExists = fs.existsSync(transcodePath);

  if (transcodeResultAlreadyExists) {
    return transcodePath;
  }

  // 只是检查转码产物是否存在的话，到这里说明转码文件不存在，返回null表示文件不存在
  if (readOnly) {
    return null;
  }

  ensureDir(path.dirname(transcodeTempPath));


  // 转码状态初始化
  transcodeTaskStatus.set(transcodeTaskIdentifier, {
    percent: 0,
  });
  function onProgress(progressObj: { percent?: number; timemark?: string }) {
    // 更新转码状态，状态来自fluent-ffmpeg直接输出的进度信息，包含percent/timemark等内容
    transcodeTaskStatus.set(transcodeTaskIdentifier, progressObj);
  }

  try {
    await audioProcessor.convertAudioToM4a(source, transcodeTempPath, targetBitRate, onProgress);
  } catch (err) {
    // 远程文件不可用（如网盘资源未就绪 / 直链失效）等异常：记录原因并清理临时文件
    recordTranscodeFailure(transcodeTaskIdentifier, err && err.message ? err.message : String(err));
    try {
      fs.rmSync(transcodeTempPath, { force: true });
    } catch {
      // 临时文件清理失败不影响主流程
    }
    throw err;
  } finally {
    // 关键：无论成功、失败还是被中断，都必须移除「进行中」标记。
    // 否则残留的僵尸状态会让后续同一文件的 /transcode 请求永远停在等待循环里。
    transcodeTaskStatus.delete(transcodeTaskIdentifier);
  }

  try {
    // 强制覆盖目标文件，由于windows系统可能会有冲突，加一个try catch保护
    fs.copyFileSync(transcodeTempPath, transcodePath);
  } catch(e) {
    console.log('trancode write file error: ', e);
  }

  fs.unlink(transcodeTempPath, (err) => {
    if (err) {
      console.error('delete temp transcode failed: ', err);
    }
  }); // 删除临时文件，不用同步等待，能删掉就行，有可能会报错，不用处理

  setTimeout(() => {
    audioCache.deleteOldTranscodeFiles(
      config.audioCacheFolderDir,
      config.transcodeKeepCount
    );
  // }, 1000 * 60 * 8); // 延时执行一次缓存清理
  }, 1000 * 10); // 延时执行一次缓存清理

  if (!fs.existsSync(transcodePath)) {
    throw new Error(`transcode final check error, output file not exist may due to some system error`);
  }

  return transcodePath;
}

// 请求一个音频对象的转码结果，如果没有解码，则立即解码，解码完成后再返回文件流
router.get('/transcode/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {
    if(!isValidRequest(req, res)) return;
    const workId = parseInt(req.params.id);
    const hashIndex = parseInt(req.params.index);
    const targetBitRate = parseSafeInt(req.query.bitRate, 128);

    const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

    // 有正在进行的转码任务，循环等待，直到转码结束（成功 或者 失败）
    // 必须设置等待上限：上游文件异常等场景下，无上限等待会把请求永久挂住
    const loopWaitMs = 1000;
    let waitCount = 0;
    let waitedMs = 0;
    while (transcodeTaskStatus.has(transcodeTaskIdentifier)) {
      if (waitedMs >= TRANSCODE_MAX_WAIT_MS) {
        console.error(`[transcode] 等待其他转码任务超过 ${TRANSCODE_MAX_WAIT_MS / 60000} 分钟，放弃：${transcodeTaskIdentifier}`);
        res.status(503).send({ error: '等待其他转码任务超时，请稍后重试' });
        return;
      }
      console.log('wait for same transcoding task...', ++waitCount);
      await asleep(loopWaitMs);
      waitedMs += loopWaitMs;
    }

    // 前一个任务刚刚失败过：直接把原因返回，避免所有等待者同时重试打爆上游
    const recentFailure = getRecentTranscodeFailure(transcodeTaskIdentifier);
    if (recentFailure) {
      res.status(502).send({ error: `转码失败：${recentFailure.message}` });
      return;
    }

    // 到这里，可能前一个转码任务已经执行完毕，这里再次检查一下对应的转码任务状态，
    // 有一个好处，如果转码成功，这里将直接sendFile
    //  如果转码失败，没有输出需要的转码文件路径，则这里会再一次尝试转码，等待转码结束后再sendFile，作为一道保险
    try {
      const readOnly = false;
      const transcodePath = await doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate, readOnly);
      res.sendFile(transcodePath);
    } catch (err) {
      next(err);
    }
});

// 获取对应音频文件的转码是否在本地可以直接使用
router.get('/pre-transcode/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res) => {

  if(!isValidRequest(req, res)) return;
  const workId = parseInt(req.params.id);
  const hashIndex = parseInt(req.params.index);
  const targetBitRate = parseSafeInt(req.query.bitRate, 128);

  // 首先直接检查是否已有转码文件可以使用
  try {
    const readOnly = true;
    const transcodePath = await doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate, readOnly);
    if (transcodePath !== null) {
      res.send({ ready: Boolean(transcodePath), progress: null });
      return;
    }
  } catch (err) {
    // 文件不存在，说明转码没有完成，后续可以尝试开启转码
    console.log('pre-transcode file not exist, ', err);
  }

  // 检查是否有正在进行中的转码任务，并返回对应的进度
  const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  if (!transcodeTaskStatus.has(transcodeTaskIdentifier)) {
    // 没有对应的转码任务
    res.send({ ready: false, progress: null });
    return;
  }

  // 有转码任务，返回其进度
  let progress = transcodeTaskStatus.get(transcodeTaskIdentifier);
  res.send({ ready: false, progress });
});

// 预请求，对一个音频对象进行转码，服务器立即返回消息，这个请求指示用来提前让服务器开始转码，
// 方便/transcode请求可以直接取转码结果而不需要长时间等待，
// 但是注意，如果pre-transcode完成前，收到了同名的/transcode请求，则会发生额外一次转码。
router.post('/pre-transcode/:id/:index', 
  param('id').isInt(),
  param('index').isInt(),
  async (req, res) => {
    if(!isValidRequest(req, res)) return;
    const workId = parseInt(req.params.id);
    const hashIndex = parseInt(req.params.index);
    const targetBitRate = parseSafeInt(req.query.bitRate, 128);
    const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

    let isInTranscoding = transcodeTaskStatus.has(transcodeTaskIdentifier);
    res.send({
      message: 'pre-transcode started',
      alreadyTranscoding: isInTranscoding,
      progress: transcodeTaskStatus.get(transcodeTaskIdentifier) || null,
    });

    if (isInTranscoding) {
      // 已有转码任务，直接退出
      console.log("already transcoding, identifier: ", transcodeTaskIdentifier);
      return;
    }

    try {
      // 转码正式开始，如果之前已经转码完成过，这个函数会很快返回
      await doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate);
    } catch (err) {
      console.error('pre-transcode failed: ', err);
    }
});

/** loudnorm 计算任务状态（供 /calculate/loudnorm/stream_notify 通知进度） */
type LoudnormTaskState = 'queued' | 'running' | 'done' | 'failed';
interface LoudnormTaskProgress {
  state: LoudnormTaskState;
  /** 0-100；拿不到源时长时为 0 */
  percent: number;
  error?: string;
  updatedAt: number;
}
interface LoudnormTask {
  info: LoudnormTaskProgress;
  emitter: EventEmitter;
  /** 计算 Promise（并发同 track 复用）；blocking 数据接口 await 它拿结果 */
  promise: Promise<{ loudnorm: unknown; peakLevels: Array<{ ptsTime: number; peakLevel: number }> }>;
}
/** 进行中 / 刚完成的 loudnorm 计算任务（key = "workId/seq"）；并发同 track 只算一次 */
const loudnormTasks = new Map<string, LoudnormTask>();
/** 终态保留时长：让迟到的 stream_notify 订阅者也能立刻拿到 done/failed */
const LOUDNORM_TASK_KEEP_MS = 60 * 1000;

function loudnormKey(workId: number, seq: number): string {
  return workId + '/' + seq;
}

function emitLoudnormProgress(task: LoudnormTask, patch: Partial<LoudnormTaskProgress>): void {
  task.info = { ...task.info, ...patch, updatedAt: Date.now() };
  task.emitter.emit('progress', task.info);
}

/** 整段 ebur128 只读统计，结果（input_i）落 t_track.lufs */
async function computeAndPersistLoudnorm(workId: number, seq: number, source: string, durationSec: number | undefined, onState: (patch: Partial<LoudnormTaskProgress>) => void): Promise<{ loudnorm: unknown; peakLevels: Array<{ ptsTime: number; peakLevel: number }> }> {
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
 * 进度由 /calculate/loudnorm/stream_notify 订阅。
 */
function startLoudnormTask(workId: number, seq: number, source: string, durationSec: number | undefined): LoudnormTask {
  const key = loudnormKey(workId, seq);
  const existing = loudnormTasks.get(key);
  if (existing && (existing.info.state === 'queued' || existing.info.state === 'running')) return existing;

  const task: LoudnormTask = {
    info: { state: 'queued', percent: 0, updatedAt: Date.now() },
    emitter: new EventEmitter(),
    promise: undefined as unknown as LoudnormTask['promise'],
  };
  task.emitter.setMaxListeners(0);
  loudnormTasks.set(key, task);
  // task 已就绪后再启动计算（onState 可能在 add() 内同步回调，必须保证 task 已存在）
  task.promise = computeAndPersistLoudnorm(workId, seq, source, durationSec, (patch) => emitLoudnormProgress(task, patch));

  const done = (patch: Partial<LoudnormTaskProgress>) => {
    emitLoudnormProgress(task, patch);
    setTimeout(() => { if (loudnormTasks.get(key) === task) loudnormTasks.delete(key); }, LOUDNORM_TASK_KEEP_MS).unref?.();
  };
  void task.promise.then(
    () => done({ state: 'done', percent: 100 }),
    (err: Error) => done({ state: 'failed', percent: 0, error: err && err.message ? err.message : String(err) }),
  );
  return task;
}

/**
 * loudnorm 计算进度通知（SSE）。本身不发起计算，只订阅 startLoudnormTask 维护的进度：
 *   客户端在发起 /calculate/loudnorm（该接口仍是阻塞式、行为不变）的同时连到这里看进度；
 *   收到 done 即数据接口也即将/已经返回结果。
 * 事件: data: {"state":"queued|running|done|failed","percent":0-100,"error"?}
 */
router.get('/calculate/loudnorm/stream_notify/:id/:hash',
  param('id').isInt(),
  param('hash').isInt(),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const work_id = Number(req.params.id);
    const seq = Number(req.params.hash);

    const trackRow = await trackStore.getTrackRow(work_id, seq);
    if (!trackRow) {
      res.status(404).send({ error: `找不到 track: ${work_id}/${seq}` });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendEvent = (data: unknown) => { res.write('data: ' + JSON.stringify(data) + '\n\n'); };

    const found = loudnormTasks.get(loudnormKey(work_id, seq));
    // 没有进行中的任务：已完成（t_track.lufs 可读）就告知 done，否则告知 idle（本接口不启动计算）
    if (!found) {
      const fresh = await trackStore.getTrackRow(work_id, seq);
      sendEvent(fresh && fresh.lufs !== null && fresh.lufs !== undefined ? { state: 'done', percent: 100 } : { state: 'idle', percent: 0 });
      res.end();
      return;
    }
    const task: LoudnormTask = found;

    let closed = false;
    const heartbeat = setInterval(() => { if (!closed) res.write(': keep-alive\n\n'); }, 15000);
    function cleanup(): void {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      task.emitter.removeListener('progress', onProgress);
      req.removeListener('close', cleanup);
    }
    function onProgress(info: LoudnormTaskProgress): void {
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

// 计算音频文件的响度 loudnorm（整段 ebur128 只读统计，input_i 即 LUFS）。
// 结果落 t_track.lufs（惰性重建），命中直接返回；旧 peakLevels 由 waveform 取代，恒为空数组以保持响应形状。
// Query: version（可选）。version=2 时走非阻塞模型（对标 waveform）：
//   命中缓存 → 200；未就绪 → 202 { status:"not_ready", notifyUrl } 并后台计算，
//   客户端连 /calculate/loudnorm/stream_notify/:id/:hash 看进度、done 后重新请求本接口。
// 不带 version 或 version != 2 时保持原来的阻塞逻辑（算完再返回）。
router.get('/calculate/loudnorm/:id/:hash',
  param('id').isInt(),
  param('hash').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = Number(req.params.id);
    const seq = Number(req.params.hash);

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      const trackRow = await trackStore.getTrackRow(work_id, seq);
      if (!trackRow) {
        res.status(404).send({ error: `找不到 track: ${work_id}/${seq}` });
        return;
      }

      // t_track.rel_path 相对作品目录；provider 需要相对媒体库根的路径
      const rootRelPath = toRootFolderRelPath(loc, trackRow.rel_path);
      // 本地库给绝对路径；远程库给签名直链，ffmpeg/ffprobe 原生支持 http(s) 输入
      const localPath = loc.provider.getLocalPath(rootRelPath);
      const source = localPath || await loc.provider.resolveSource(rootRelPath);

      const emptyLoudnorm = {
        input_i: '', input_tp: '', input_lra: '', input_thresh: '',
        output_i: '', output_tp: '', output_lra: '', output_thresh: '',
        normalization_type: '', target_offset: '',
      };
      const fromCache = (lufs: number | string) => ({
        loudnorm: { ...emptyLoudnorm, input_i: Number(lufs).toFixed(2) },
        peakLevels: [] as Array<{ ptsTime: number; peakLevel: number }>,
      });

      // 已有缓存：直接返回（持久化的只有 input_i 标量）
      if (trackRow.lufs !== null && trackRow.lufs !== undefined) {
        res.send(fromCache(trackRow.lufs));
        return;
      }

      console.log("start computing loudnorm for: ", `${work_id}/${seq}`);
      const durationSec = (trackRow.duration === null || trackRow.duration === undefined) ? undefined : Number(trackRow.duration);
      // 并发同 track 复用同一个计算任务（等价于原 lufsCalculateTaskStatus 的去重）
      const task = startLoudnormTask(work_id, seq, source, durationSec);

      // version=2：非阻塞——立即返回 202 not_ready + notifyUrl（进度走 stream_notify）
      if (Number(req.query.version) === 2) {
        res.setHeader('Retry-After', '1');
        res.status(202).send({
          status: 'not_ready',
          workId: work_id,
          seq,
          notifyUrl: '/api/media/calculate/loudnorm/stream_notify/' + work_id + '/' + seq,
        });
        return;
      }

      // 默认（不带 version 或 version != 2）：保持原阻塞逻辑，算完再返回
      const payload = await task.promise;
      console.log("finished computing loudnorm for: ", `${work_id}/${seq}`, (payload.loudnorm as { input_i?: string } | undefined)?.input_i);

      res.send(payload);
    } catch(e) {
      next(e);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// 方案 B：如实返回该 track 的属性 + 波形（紧凑二进制），与旧的 /calculate/loudnorm 平行存在。
//   - 以原文件为准：ffprobe 读出源采样率/声道数/编码，按原始采样率、原始声道数解码聚合，
//     不做客户端指定的重采样/上混下混；客户端如何再处理是客户端的事；
//   - 计算/存储永远是基准分辨率 DEFAULT_WAVEFORM_BUCKET_SEC=0.05s（将来持久化也按此存）；
//     客户端可传 resolution（秒/桶，>=0.05s）请求更粗的数据，服务端在 0.05s 数据上合并返回，不重新解码；
//   - KWAV 二进制头部如实携带源 sampleRate / channels / duration；
//   - 远程库同样支持：会完整解码一次，结果落盘到 audio_cache/<番号>/waveform/<seq>.kwav，
//     之后每次请求直接读该文件（无进程内内存缓存）。
// 查询参数: resolution（别名 bucketDurationSec，秒/桶，<=0.05 时按 0.05 返回）
//
// 异步契约（与旧的同步返回不同）:
//   - 有缓存 → 200 直接返回 KWAV 二进制；
//   - 未就绪 → 202 { status: "not_ready", notifyUrl }，并在后台启动计算（并发同 track 去重）；
//   - 客户端随后连 GET /calculate/waveform/stream_notify/:id/:hash（SSE）拿进度，
//     收到 { state: "done" } 后重新请求本接口取数据。stream_notify 不发起计算。
// ─────────────────────────────────────────────────────────────
/** 只返回 KWAV 紧凑二进制；解码所需元信息都在其 40 字节头里。 */
function sendWaveform(res: express.Response, buffer: Buffer): void {
  res.setHeader('Content-Type', 'application/octet-stream');
  res.send(buffer);
}

/** 波形计算任务状态（供 /calculate/waveform/stream_notify 通知进度） */
type WaveformTaskState = 'queued' | 'running' | 'done' | 'failed';
interface WaveformTaskProgress {
  state: WaveformTaskState;
  /** 0-100；拿不到源时长时为 0 */
  percent: number;
  error?: string;
  updatedAt: number;
}
interface WaveformTask {
  info: WaveformTaskProgress;
  emitter: EventEmitter;
}
/** 进行中 / 刚完成的波形计算任务（key = "workId/seq"）；并发同 track 只算一次 */
const waveformTasks = new Map<string, WaveformTask>();
/** 终态保留时长：让迟到的 stream_notify 订阅者也能立刻拿到 done/failed */
const WAVEFORM_TASK_KEEP_MS = 60 * 1000;

function waveformKey(workId: number, seq: number): string {
  return workId + '/' + seq;
}

function emitWaveformProgress(task: WaveformTask, patch: Partial<WaveformTaskProgress>): void {
  task.info = { ...task.info, ...patch, updatedAt: Date.now() };
  task.emitter.emit('progress', task.info);
}

/** 只读缓存：命中返回解码结果，未命中/读盘失败返回 null（不发起计算） */
async function readCachedWaveform(workId: number, seq: number, wantFormat: string): Promise<{ buffer: Buffer; waveform: AudioWaveform } | null> {
  const row = await trackStore.getTrackRow(workId, seq);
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

/** 解码聚合 → 编码 → 原子落盘 → 登记 t_track */
async function computeAndPersistWaveform(workId: number, seq: number, source: string, wantFormat: string, onState: (patch: Partial<WaveformTaskProgress>) => void): Promise<{ buffer: Buffer; waveform: AudioWaveform }> {
  const waveform = await heavyTaskQueue.add(() => {
    onState({ state: 'running', percent: 0 });
    return getAudioWaveform(source, { onProgress: (percent) => onState({ state: 'running', percent }) });
  });
  const buffer = encodeAudioWaveform(waveform);
  try {
    const abs = audioCache.genWaveformPath(config.audioCacheFolderDir, workId, seq);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + '.tmp';
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, abs);
    await trackStore.updateTrackWaveform(workId, seq, audioCache.relativeWaveformPath(workId, seq), wantFormat, waveform.bucketDurationSec);
  } catch (e) {
    console.error('persist waveform failed: ', e);
  }
  return { buffer, waveform };
}

/**
 * 启动（或复用）该 track 的后台波形计算。并发同 track 只算一次；只维护状态，不阻塞请求。
 * 进度由 /calculate/waveform/stream_notify 订阅。
 */
function startWaveformTask(workId: number, seq: number, source: string, wantFormat: string): WaveformTask {
  const key = waveformKey(workId, seq);
  const existing = waveformTasks.get(key);
  if (existing && (existing.info.state === 'queued' || existing.info.state === 'running')) return existing;

  const task: WaveformTask = {
    info: { state: 'queued', percent: 0, updatedAt: Date.now() },
    emitter: new EventEmitter(),
  };
  task.emitter.setMaxListeners(0);
  // 注意：从这里到 set() 之间没有 await，保证并发请求能看到刚登记的任务
  waveformTasks.set(key, task);

  const done = (patch: Partial<WaveformTaskProgress>) => {
    emitWaveformProgress(task, patch);
    setTimeout(() => { if (waveformTasks.get(key) === task) waveformTasks.delete(key); }, WAVEFORM_TASK_KEEP_MS).unref?.();
  };
  void computeAndPersistWaveform(workId, seq, source, wantFormat, (patch) => emitWaveformProgress(task, patch)).then(
    () => done({ state: 'done', percent: 100 }),
    (err: Error) => done({ state: 'failed', percent: 0, error: err && err.message ? err.message : String(err) }),
  );
  return task;
}

/**
 * waveform 计算进度通知（SSE）。本身不发起计算，只订阅 startWaveformTask 维护的进度：
 *   客户端 /calculate/waveform 拿到 202 not_ready 后连到这里，收到 done 后重新请求数据接口。
 * 事件: data: {"state":"queued|running|done|failed","percent":0-100,"error"?}
 */
router.get('/calculate/waveform/stream_notify/:id/:hash',
  param('id').isInt(),
  param('hash').isInt(),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const work_id = Number(req.params.id);
    const seq = Number(req.params.hash);

    const trackRow = await trackStore.getTrackRow(work_id, seq);
    if (!trackRow) {
      res.status(404).send({ error: '找不到 track: ' + work_id + '/' + seq });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendEvent = (data: unknown) => { res.write('data: ' + JSON.stringify(data) + '\n\n'); };

    const found = waveformTasks.get(waveformKey(work_id, seq));
    // 没有进行中的任务：已完成（缓存可读）就告知 done，否则告知 idle（本接口不启动计算）
    if (!found) {
      const cached = await readCachedWaveform(work_id, seq, 'KWAV/' + WAVEFORM_VERSION);
      sendEvent(cached ? { state: 'done', percent: 100 } : { state: 'idle', percent: 0 });
      res.end();
      return;
    }
    const task: WaveformTask = found;

    let closed = false;
    const heartbeat = setInterval(() => { if (!closed) res.write(': keep-alive\n\n'); }, 15000);
    function cleanup(): void {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      task.emitter.removeListener('progress', onProgress);
      req.removeListener('close', cleanup);
    }
    function onProgress(info: WaveformTaskProgress): void {
      if (closed) return;
      sendEvent(info);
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
);

router.get('/calculate/waveform/:id/:hash',
  param('id').isInt(),
  param('hash').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = Number(req.params.id);
    const seq = Number(req.params.hash);

    try {
      const trackRow = await trackStore.getTrackRow(work_id, seq);
      if (!trackRow) {
        res.status(404).send({ error: '找不到 track: ' + work_id + '/' + seq });
        return;
      }

      const wantFormat = 'KWAV/' + WAVEFORM_VERSION;

      // 客户端可选分辨率：计算/存储永远按基准 0.05s，更粗的请求在基准数据上合并
      let resolution = Number(req.query.resolution !== undefined ? req.query.resolution : req.query.bucketDurationSec);
      if (!Number.isFinite(resolution) || resolution <= 0) resolution = DEFAULT_WAVEFORM_BUCKET_SEC;
      if (resolution < DEFAULT_WAVEFORM_BUCKET_SEC) resolution = DEFAULT_WAVEFORM_BUCKET_SEC;
      if (resolution > 60) resolution = 60;

      // 1) 有缓存：直接返回（不解析源路径，远程库也不会为此再取直链）
      const cached = await readCachedWaveform(work_id, seq, wantFormat);
      if (cached) {
        if (resolution > cached.waveform.bucketDurationSec) {
          sendWaveform(res, encodeAudioWaveform(mergeAudioWaveform(cached.waveform, resolution)));
        } else {
          sendWaveform(res, cached.buffer);
        }
        return;
      }

      // 2) 未就绪：解析源路径并在后台启动计算（并发同 track 去重），返回 202 not_ready。
      //    进度由 /calculate/waveform/stream_notify 通知；完成后客户端重新请求本接口。
      const work = await db.knex('t_work')
        .select('root_folder', 'dir')
        .where('id', '=', work_id)
        .first();
      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({ error: '找不到文件夹: "' + work.root_folder + '"，请尝试重启服务器或重新扫描.' });
        return;
      }
      // t_track.rel_path 相对作品目录；provider 需要相对媒体库根的路径
      const rootRelPath = toRootFolderRelPath(loc, trackRow.rel_path);
      // 本地库给绝对路径；远程库给签名直链（ffmpeg/ffprobe 原生支持 http 输入）
      const localPath = loc.provider.getLocalPath(rootRelPath);
      const source = localPath || await loc.provider.resolveSource(rootRelPath);

      startWaveformTask(work_id, seq, source, wantFormat);
      res.setHeader('Retry-After', '1');
      res.status(202).send({
        status: 'not_ready',
        workId: work_id,
        seq,
        notifyUrl: '/api/media/calculate/waveform/stream_notify/' + work_id + '/' + seq,
      });
    } catch (e) {
      next(e);
    }
  }
);

export default router;
