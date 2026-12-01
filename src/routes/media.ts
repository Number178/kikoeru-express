import express from 'express';
const router = express.Router();
import { config } from '../config';
import { knex, getTranslateTasks, updateWorkWritebackLyricStatus } from '../database/db';
import { param } from 'express-validator';
import fs from 'fs';
import path from 'path';
import jschardet from 'jschardet';
import { getTrackList, audioLyricMatchLevel, formatSeconds, parseSafeInt, asleep, getTrackBySeq, lyricMatchName } from '../filesystem/utils';
import { joinFragments } from './utils/url';
import { resolveWork, resolveTrackPath, requireLocalRoot, toRootFolderRelPath } from '../filesystem/backend/registry';
import { isValidRequest } from './utils/validate';
import iconv from 'iconv-lite';
import { parseLrc, parseSrtOrVtt } from '../filesystem/lyricParser';
import { AILyricTaskStatus } from '../common';
import { genTranscodeTaskIdentifier } from '../filesystem/audioProcessor';
import { getTrackRow } from '../database/trackStore';
import { checkWritebackAccess, getWritebackConfig } from '../auth/kikoetaWriteback';
import { KIKOETA_LYRIC_FOLDER, KIKOETA_LYRIC_SUFFIX, isKikoetaLyricPath, writeKikoetaLyric } from '../filesystem/kikoetaLyrics';
import { normalizeWorkRelPath, WorkFileError } from '../filesystem/workFileManager';
import {
  createMediaProcessRouter,
  doTranscodeOrReadFromCache,
  runTranscodeTask,
  getRecentTranscodeFailure,
  TRANSCODE_MAX_WAIT_MS,
  transcodeRegistry,
  loudnormRegistry,
  startLoudnormTask,
} from './media-process';

const supportedLyricExtensions = [".lrc", ".srt", ".vtt"];

// GET (stream) a specific track from work folder
router.get('/stream/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  (req, res, next) => {
    if(!isValidRequest(req, res)) return;

    knex('t_work')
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

    knex('t_work')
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
      const work = await knex('t_work')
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

      const aiLrcTaskList = await getTranslateTasks(work_id, null, [AILyricTaskStatus.SUCCESS]);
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
        // 歌词文件名归一化：去掉 .kikoeta.lrc / 歌词扩展名 / 音频扩展名
        const lyricName = lyricMatchName(lrcTrack.title);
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
      const work = await knex('t_work')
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

/** 把编辑页的行数组序列化成 WebVTT 文本 */
function buildVttContent(lyricLines: Array<{ time: number; timeEnd?: number; text: string }>): string {
  let content = 'WEBVTT\n\n';
  for (let i = 0; i < lyricLines.length; ++i) {
    const oneLyric = lyricLines[i];
    const startMillis = oneLyric.time;
    let endMills = oneLyric.timeEnd >= 0 ? oneLyric.timeEnd : null;
    if (endMills === null) {
      if (i === lyricLines.length - 1) {
        endMills = startMillis + 60 * 1000 * 3600 * 3600; // 加上一个很长的时间作为末尾
      } else {
        endMills = lyricLines[i + 1].time - 1; // 以下一句歌词的开始时间作为结尾
      }
    }

    const startTs = formatSeconds(startMillis / 1000, true);
    const endTs = formatSeconds(endMills / 1000, true);
    content += `${startTs} --> ${endTs}\n${oneLyric.text}\n\n`;
  }
  return content;
}

/**
 * 保存歌词（现成的文件编辑接口）。
 *
 * - `writePath` 以 `.vtt` 结尾：沿用编辑页行为，把 `lrc` 行数组序列化成 VTT 写入；
 * - `writePath` 以 `.lrc` 结尾：写入 `content` 原始文本；
 * - `writePath` 形如 `kikoeta.lrc/<源文件名>.kikoeta.lrc`：外部客户端回写 AI 歌词，
 *   额外校验回写开关/密钥，独占创建（不覆盖已有歌词），成功后只把作品标记为
 *   带「回传歌词」。
 */
router.post('/save-lrc/:id',
  param('id').isInt(),
  async (req: express.Request & { user?: { name: string, group: string } }, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const body = req.body || {};
    const lyricLines = body.lrc;

    let writePath: string;
    try {
      writePath = normalizeWorkRelPath(body.writePath);
    } catch (err) {
      res.status(400).send({ error: err instanceof WorkFileError ? err.message : '保存路径无效' });
      return;
    }

    const isWriteback = isKikoetaLyricPath(writePath);
    // 回写保留目录：任何看起来像回写路径的写入都必须严格符合
    // `kikoeta.lrc/<源文件名>.kikoeta.lrc`，否则会被普通 .lrc 分支接受，
    // 绕过回写开关与密钥校验，或在 kikoeta.lrc 文件夹里写任意歌词。
    const looksLikeWriteback = writePath.split('/')[0].toLowerCase() === KIKOETA_LYRIC_FOLDER
      || writePath.toLowerCase().endsWith(KIKOETA_LYRIC_SUFFIX);
    if (looksLikeWriteback && !isWriteback) {
      res.status(400).send({
        code: 'invalid_request',
        error: `Kikoeta 回写路径必须位于 ${KIKOETA_LYRIC_FOLDER} 文件夹内`,
      });
      return;
    }

    const extension = path.extname(writePath).toLowerCase();
    if (!isWriteback && extension !== '.vtt' && extension !== '.lrc') {
      res.status(400).send({ error: `只能保存 .lrc / .vtt 歌词文件，当前保存路径格式无效：${writePath}` });
      return;
    }
    if (isWriteback || extension === '.lrc') {
      if (typeof body.content !== 'string' || !body.content.trim()) {
        res.status(400).send({ error: '缺少歌词内容：保存 .lrc 需要提供 content 文本' });
        return;
      }
    } else if (!Array.isArray(lyricLines)) {
      res.status(400).send({ error: '缺少歌词内容：保存 .vtt 需要提供 lrc 行数组' });
      return;
    }

    if (isWriteback) {
      const denied = checkWritebackAccess(getWritebackConfig(config), {
        authEnabled: config.auth,
        user: req.user,
        key: req.get('X-Kikoeru-Writeback-Key'),
      });
      if (denied) {
        res.status(denied.status).send({ code: denied.code });
        return;
      }
    }

    try {
      const work = await knex('t_work')
        .select('root_folder', 'dir', 'lyric_status')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      // 保存歌词会写入作品文件夹：远程只读媒体库不支持
      const absWorkDir = requireLocalRoot(loc, '保存歌词到作品文件夹');

      if (isWriteback) {
        const written = await writeKikoetaLyric(absWorkDir, writePath, body.content);
        // 回写只标记「回传歌词」，不改动 AI / 本地字幕标签
        await updateWorkWritebackLyricStatus(true, String(work.lyric_status || ''), parseInt(work_id, 10));
        res.send({ result: true, unchanged: written === 'unchanged' });
        return;
      }

      const absWritePath = path.join(absWorkDir, writePath);
      const content = extension === '.lrc' ? body.content : buildVttContent(lyricLines);
      fs.writeFileSync(absWritePath, content, 'utf8');

      res.send({
        result: true,
      });
    } catch(e) {
      const code = (e as { code?: string }).code;
      if (isWriteback && code) {
        // 回写错误码与客户端约定保持一致
        if (code === 'EEXIST') {
          res.status(409).send({ code: 'lyrics_conflict' });
          return;
        }
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          res.status(404).send({ code: 'source_unavailable' });
          return;
        }
        if (code === 'EINVAL' || code === 'ENAMETOOLONG') {
          res.status(400).send({ code: 'invalid_request' });
          return;
        }
        if (['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(code)) {
          res.status(503).send({ code: 'directory_unwritable' });
          return;
        }
      }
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
      const work = await knex('t_work')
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

      const aiLrcTaskList = await getTranslateTasks(work_id, null, [AILyricTaskStatus.SUCCESS]);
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
        // 歌词文件名归一化：去掉 .kikoeta.lrc / 歌词扩展名 / 音频扩展名
        const lyricName = lyricMatchName(lrcTrack.title);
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



// 请求一个音频对象的转码结果，如果没有解码，则立即解码，解码完成后再返回文件流
router.get('/transcode/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {
    if(!isValidRequest(req, res)) return;
    const workId = parseInt(req.params.id);
    const hashIndex = parseInt(req.params.index);
    const targetBitRate = parseSafeInt(req.query.bitRate, 128);

    const transcodeTaskIdentifier = genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

    // 有正在进行的转码任务，循环等待，直到转码结束（成功 或者 失败）
    // 必须设置等待上限：上游文件异常等场景下，无上限等待会把请求永久挂住
    const loopWaitMs = 1000;
    let waitCount = 0;
    let waitedMs = 0;
    while (transcodeRegistry.isActive(transcodeTaskIdentifier)) {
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
      const transcodePath = await runTranscodeTask(workId, hashIndex, targetBitRate);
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
  const transcodeTaskIdentifier = genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  const active = transcodeRegistry.getActive(transcodeTaskIdentifier);
  if (!active) {
    // 没有对应的转码任务
    res.send({ ready: false, progress: null });
    return;
  }

  // 有转码任务，返回其原始进度对象
  res.send({ ready: false, progress: active.info.extra ?? { percent: active.info.percent } });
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
    const transcodeTaskIdentifier = genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

    const active = transcodeRegistry.getActive(transcodeTaskIdentifier);
    let isInTranscoding = Boolean(active);
    res.send({
      message: 'pre-transcode started',
      alreadyTranscoding: isInTranscoding,
      progress: active ? (active.info.extra ?? { percent: active.info.percent }) : null,
    });

    if (isInTranscoding) {
      // 已有转码任务，直接退出
      console.log("already transcoding, identifier: ", transcodeTaskIdentifier);
      return;
    }

    try {
      // 转码正式开始，如果之前已经转码完成过，这个函数会很快返回
      await runTranscodeTask(workId, hashIndex, targetBitRate);
    } catch (err) {
      console.error('pre-transcode failed: ', err);
    }
});


// 计算音频文件的响度 loudnorm（整段 ebur128 只读统计，input_i 即 LUFS）。
// 结果落 t_track.lufs（惰性重建），命中直接返回；旧 peakLevels 由 waveform 取代，恒为空数组以保持响应形状。
router.get('/calculate/loudnorm/:id/:hash',
  param('id').isInt(),
  param('hash').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = Number(req.params.id);
    const seq = Number(req.params.hash);

    try {
      const work = await knex('t_work')
        .select('root_folder', 'dir')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      const trackRow = await getTrackRow(work_id, seq);
      if (!trackRow) {
        res.status(404).send({ error: `找不到 track: ${work_id}/${seq}` });
        return;
      }

      // t_track.rel_path 相对作品目录；provider 需要相对媒体库根的路径
      const rootRelPath = toRootFolderRelPath(loc, trackRow.rel_path);
      // 本地库给绝对路径；远程库给签名直链，ffmpeg/ffprobe 原生支持 http(s) 输入
      const localPath = loc.provider.getLocalPath(rootRelPath);
      const source = localPath || await loc.provider.resolveSource(rootRelPath);
      const loudnormTaskKey = `${work_id}/${seq}`;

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

      // 同一 track 计算去重：等待进行中的任务，若已完成则命中缓存
      const active = loudnormRegistry.getActive(loudnormTaskKey);
      if (active) {
        await active.promise;
        const fresh = await getTrackRow(work_id, seq);
        if (fresh && fresh.lufs !== null && fresh.lufs !== undefined) {
          res.send(fromCache(fresh.lufs));
          return;
        }
      }

      console.log("start computing loudnorm for: ", loudnormTaskKey);
      const durationSec = (trackRow.duration === null || trackRow.duration === undefined) ? undefined : Number(trackRow.duration);
      const task = startLoudnormTask(work_id, seq, source, durationSec);
      const payload = await task.promise as { loudnorm: unknown; peakLevels: Array<{ ptsTime: number; peakLevel: number }> };
      console.log("finished computing loudnorm for: ", loudnormTaskKey, (payload.loudnorm as { input_i?: string } | undefined)?.input_i);

      res.send(payload);
    } catch(e) {
      next(e);
    }
  }
);

// 统一长任务接口（transcode / loudnorm / waveform 的 status / start / stream_notify / result）
// 在独立模块 media-process.ts 中实现并挂载于 /api/media/task/:task/...
router.use('/', createMediaProcessRouter());

export default router;
