const express = require('express');
const router = express.Router();
const { config } = require('../src/config');
const db = require('../database/db');
const { param } = require('express-validator');
const fs = require('fs');
const path = require('path');
const jschardet = require('jschardet');
const { getTrackList, supportedMediaExtList, audioLyricMatchLevel, ensureIsJsonObject, formatSeconds, ensureDir, parseSafeInt, asleep } = require('../src/filesystem/utils');
const { joinFragments } = require('./utils/url')
const { isValidRequest } = require('./utils/validate')
const jimp = require("jimp")
const iconv = require('iconv-lite');
const { parseLrc, parseSrtOrVtt } = require('../src/filesystem/lyricParser');
const { AILyricTaskStatus } = require('../src/common');
const audioProcessor = require('../src/filesystem/audioProcessor');
const { PersistentCache } = require('../src/utils/PersistentCache');
const { heavyTaskQueue, lightTaskQueue } = require('../src/utils/TaskQueue');

const supportedLyricExtensions = [".lrc", ".srt", ".vtt"];
const transcodeTaskStatus = new Map(); // 记录预转码文件请求，避免对同一个文件重复转码

const lufsCalculateTaskStatus = new Map(); // 记录lufs响度数据计算任务，避免对同一个任务反复计算浪费算力
const lufsPersistentCache = new PersistentCache(config.persistentLUFSCachePath, 500);


// GET (stream) a specific track from work folder
router.get('/stream/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  (req, res, next) => {
    if(!isValidRequest(req, res)) return;

    db.knex('t_work')
      .select('root_folder', 'dir', 'memo')
      .where('id', '=', req.params.id)
      .first()
      .then((work) => {
        const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
        if (rootFolder) {
          getTrackList(req.params.id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
            .then((tracks) => {
              const track = tracks[req.params.index];

              const fileName = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
              const extName = path.extname(fileName).toLocaleLowerCase();
              if (extName === '.txt' || extName === '.lrc') {
                const fileBuffer = fs.readFileSync(fileName);
                const charsetMatch = jschardet.detect(fileBuffer).encoding;
                if (charsetMatch) {
                  res.setHeader('Content-Type', `text/plain; charset=${charsetMatch}`);
                }
              }
              if (extName === '.flac') {
                // iOS不支持audio/x-flac
                res.setHeader('Content-Type', `audio/flac`);
              }

              // Offload from express, 302 redirect to a virtual directory in a reverse proxy like Nginx
              // Only redirect media files, not including text files and lrcs because we need charset detection
              // so that the browser properly renders them
              if (config.offloadMedia && extName !== '.txt' && extName !== '.lrc') {
                // Path controlled by config.offloadMedia and config.offloadStreamPath
                // By default: /media/stream/VoiceWork/RJ123456/subdirs/track.mp3
                // If the folder is deeper: /media/stream/VoiceWork/second/RJ123456/subdirs/track.mp3
                const baseUrl = config.offloadStreamPath;
                let offloadUrl = joinFragments(baseUrl, rootFolder.name, work.dir, track.subtitle || '', track.title);
                if (process.platform === 'win32') {
                  offloadUrl = offloadUrl.replace(/\\/g, '/');
                }

                res.redirect(offloadUrl);
              } else {
                // By default, serve file through express
                res.sendFile(fileName);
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
      .select('root_folder', 'dir', 'memo')
      .where('id', '=', req.params.id)
      .first()
      .then((work) => {
        const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
        if (rootFolder) {
          getTrackList(req.params.id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
            .then((tracks) => {
              const track = tracks[req.params.index];

              // Offload from express, 302 redirect to a virtual directory in a reverse proxy like Nginx
              if (config.offloadMedia) {
                // Path controlled by config.offloadMedia and config.offloadDownloadPath
                // By default: /media/download/VoiceWork/RJ123456/subdirs/track.mp3
                // If the folder is deeper: /media/download/VoiceWork/second/RJ123456/subdirs/track.mp3
                const baseUrl = config.offloadDownloadPath;
                let offloadUrl = joinFragments(baseUrl, rootFolder.name, work.dir, track.subtitle || '', track.title);
                if (process.platform === 'win32') {
                  offloadUrl = offloadUrl.replace(/\\/g, '/');
                }

                // Note: you should set 'Content-Disposition: attachment' header in your reverse proxy for the download virtual directory
                // By default the directory is /media/download
                res.redirect(offloadUrl);
              } else {
                // By default, serve file through express
                res.download(path.join(rootFolder.path, work.dir, track.subtitle || '', track.title));
              }
            })
            .catch(err => next(err));
        } else {
          res.status(500).send({error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.`});
        }
      });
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
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
      const track = tracks[track_index];
      // const fileLoc = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
      // const fileDir = path.join(rootFolder.path, work.dir, track.subtitle || '');

      console.log("[find-lrc]", track.subtitle, track.title)

      const lyricTracks = tracks.filter((track) => {
        const ext = path.extname(track.title).toLowerCase();
        return supportedLyricExtensions.includes(ext);
      });
      console.log("[find-lrc] tracks: ", lyricTracks)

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
        console.log("[find-lrc] ", fileBasename, lyricName, matchLevel)

        // 歌词和音频文件的文件夹路径不同的情况下，matchLeve稍微增加一点
        if (lrcTrack.subtitle != track.subtitle) {
          matchLevel += 0.5
        }

        return Object.assign({ matchLevel }, lrcTrack);
      })

      // 根据匹配排名排序，越相似matchLeve越小
      // 负数表示完全不匹配的数据，负数的大小没有任何参考意义，仅有正数才有意义
      matchedTracks.sort((la, lb) => la.matchLevel - lb.matchLevel);
      console.log("[find-lrc] matchedTracks: ", matchedTracks)

      res.send({
        result: true,
        lyricList: matchedTracks,
      });
    } catch (err) {
      next(err)
    }
  }
)

// 根据query-lrc选择的歌词，返回对应的歌词内容
router.get('/fetch-lrc/:id/:hash/:ai',
  param('id').isInt(),
  param('hash').isInt(),
  param('ai').isInt(), // 是否是ai歌词，0 = false，1 = true
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const hash = req.params.hash; // hash可以表示歌词文件的hash，也可以是ai翻译歌词任务的id
    const is_ai_lyric = Number(req.params.ai) == 1

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      let fileName = "";
      if (is_ai_lyric) {
        // ai歌词
        const lyricFolder = config.lyricFolderDir;
        fileName = path.join(lyricFolder, `${hash}.lrc`);
      } else {
        const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
        const track = tracks[hash];
        // 本地文件歌词
        fileName = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
      }

      const fileBuffer = fs.readFileSync(fileName);
      const charsetMatch = jschardet.detect(fileBuffer).encoding;
      const fileContent = iconv.decode(fileBuffer, charsetMatch);

      let lrc = [];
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
)

router.post('/save-lrc/:id', 
  param('id').isInt(),
  async (req, res, next) => {
    const work_id = req.params.id
    const writePath = req.body.writePath;
    const lyricLines = req.body.lrc;

    if (!writePath.endsWith(".vtt")) {
      res.status(500).send({ error: `只能保存vtt格式的歌词文件，当前保存路径格式无效${writePath}`});
      return;
    }

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      const absWorkDir = path.join(rootFolder.path, work.dir);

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

      fs.writeFileSync(absWritePath, vtt_content)

      res.send({
        result: true,
      });
    } catch(e) {
      next(e)
    }
  }
)

router.get('/check-lrc/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const track_index = req.params.index;

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
      const track = tracks[track_index];
      // const fileLoc = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
      // const fileDir = path.join(rootFolder.path, work.dir, track.subtitle || '');

      console.log("[find-lrc]", track.subtitle, track.title)

      const lyricTracks = tracks.filter((track) => {
        const ext = path.extname(track.title).toLowerCase();
        return supportedLyricExtensions.includes(ext);
      });
      console.log("[find-lrc] tracks: ", lyricTracks)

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
        console.log("[find-lrc] ", fileBasename, lyricName, matchLevel)

        // 歌词和音频文件的文件夹路径不同的情况下，matchLeve稍微增加一点，增加分离度
        if (lrcTrack.subtitle != track.subtitle) {
          matchLevel += 0.5
        }

        return Object.assign({ matchLevel }, lrcTrack);
      })
      .filter((lrcTrack) => lrcTrack.matchLevel >= 0);

      // 根据匹配排名排序，越相似matchLeve越小
      matchedTracks.sort((la, lb) => la.matchLevel - lb.matchLevel);
      console.log("[find-lrc] matchedTracks: ", matchedTracks)

      if (matchedTracks.length == 0) {
        res.send({ result: false, message: '不存在歌词文件', hash: '' });
        return;
      }

      // 找到最匹配的歌词文件，尝试读取内容并直接返回
      const bestLrcTrack = matchedTracks[0];

      let fileName = "";
      if (bestLrcTrack.isAI) {
        // ai歌词
        const lyricFolder = config.lyricFolderDir;
        fileName = path.join(lyricFolder, `${bestLrcTrack.hash}.lrc`);
      } else {
        // 本地文件歌词
        fileName = path.join(rootFolder.path, work.dir, bestLrcTrack.subtitle || '', bestLrcTrack.title);
      }
      const fileBuffer = fs.readFileSync(fileName);
      const charsetMatch = jschardet.detect(fileBuffer).encoding;
      const fileContent = iconv.decode(fileBuffer, charsetMatch);

      let lrc = [];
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
      next(err)
    }
  });

// GET (stream) a specific track from work folder
router.get('/small-img/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res) => {
    if(!isValidRequest(req, res)) return;
    const work = await db.knex('t_work')
      .select('root_folder', 'dir')
      .where('id', '=', req.params.id)
      .first();
    const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
    if (rootFolder) {
      const tracks = await getTrackList(req.params.id, path.join(rootFolder.path, work.dir));
      const track = tracks[req.params.index];
      const fileName = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
      const extName = path.extname(fileName).toLowerCase();
      if ([".jpg", ".png", ".bmp"].includes(extName)) {
        const img = await jimp.read(fileName);
        const scaledBuf = await img.scaleToFit(64, 64).getBufferAsync(jimp.MIME_JPEG);
        res.setHeader('content-type', 'image/jpeg');
        res.send(scaledBuf);
      } else if (".webp" === extName) {
        // jimp 不支持webp格式的图像，这里直接发送原始图像文件
        res.sendFile(fileName);
      } else {
        res.status(500).send({error: `获取小图像失败，不支持的图像格式"${extName}"`});
      }
    } else {
      res.status(500).send({error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.`});
    }
});

// 服务器转码的通用处理逻辑
// 如果对应文件的转码任务尚未完成，则立即开始转码，转码结束后返回，返回转码输出文件路径，
//    如果已经转码完成，则立即返回转码输出文件路径
// 本文件不负责处理
// 返回一个可以被发送的本地文件路径
// 如果readOnly == true，标识仅检查转码文件是否存在，如果存在，返回转码文件的路径，如果不存在，则抛异常
async function doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate, readOnly=false) {
  const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  const work = await db.knex('t_work')
    .select('root_folder', 'dir', 'memo')
    .where('id', '=', workId)
    .first();

  const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
  if (!rootFolder) {
    throw new Error(`找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.`);
  }
  const tracks = await getTrackList(workId, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
  const track = tracks[hashIndex];

  const fileFullPath = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
  const extName = path.extname(fileFullPath).toLocaleLowerCase();
  if (!supportedMediaExtList.includes(extName)) {
    throw new Error(`Unsupported media type`)
  }

  const transcodePath = audioProcessor.genTranscodeOutputPath(workId, hashIndex, targetBitRate, config.transcodeFolderDir);
  const transcodeTempPath = audioProcessor.genTranscodeTempOutputPath(config.transcodeTempFolderDir);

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
  function onProgress(progressObj) {
    // 更新转码状态，状态来自fluent-ffmpeg直接输出的进度信息，包含percent/timemark等内容
    transcodeTaskStatus.set(transcodeTaskIdentifier, progressObj);
  }
  await audioProcessor.convertAudioToM4a(fileFullPath, transcodeTempPath, targetBitRate, onProgress);
  transcodeTaskStatus.delete(transcodeTaskIdentifier);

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
    audioProcessor.deleteOldFiles(
      config.transcodeFolderDir,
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
    const workId = req.params.id;
    const hashIndex = req.params.index;
    const targetBitRate = parseSafeInt(req.query.bitRate, 128);

    const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

    // 有正在进行的转码任务，循环等待，直到转码结束（成功 或者 失败）
    const loopWaitMs = 1000;
    let waitCount = 0;
    while (transcodeTaskStatus.has(transcodeTaskIdentifier)) {
      console.log('wait for same transcoding task...', ++waitCount);
      await asleep(loopWaitMs);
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
  async (req, res, next) => {

  if(!isValidRequest(req, res)) return;
  const workId = req.params.id;
  const hashIndex = req.params.index;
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
  }

  // 检查是否有正在进行中的转码任务，并返回对应的进度
  const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  if (!transcodeTaskStatus.has(transcodeTaskIdentifier)) {
    // 没有对应的转码任务
    res.send({ ready: false, progress: null });
    return;
  }

  // 有转码任务，返回其进度
  progress = transcodeTaskStatus.get(transcodeTaskIdentifier);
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
    const workId = req.params.id;
    const hashIndex = req.params.index;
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
      console.log("already transcoding, identifier: ", transcodeTaskIdentifier)
      return;
    }

    try {
      // 转码正式开始，如果之前已经转码完成过，这个函数会很快返回
      await doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate);
    } catch (err) {
      console.error('pre-transcode failed: ', err);
    }
});

// 计算音频文件的响度loudnorm，其中loudnorm.input_i是LUFS，如果有缓存，则直接取缓存数据
router.get('/calculate/loudnorm/:id/:hash',
  param('id').isInt(),
  param('hash').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const hash = req.params.hash; // hash可以表示歌词文件的hash，也可以是ai翻译歌词任务的id

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
        return;
      }

      let fileName = "";
      const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
      const track = tracks[hash];
      // 本地输入文件路径
      fileName = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);

      let audioInfo = {
        fileSize: 0, // not impl yet
      };

      // 有计算任务，等待计算完成
      if (lufsCalculateTaskStatus.has(fileName)) {
        await lufsCalculateTaskStatus.get(fileName);
      }

      if (lufsPersistentCache.has(fileName)) {
        // 获取缓存，直接返回
        audioInfo = lufsPersistentCache.get(fileName);
      } else {
        console.log("start computing loudnorm for: ", fileName);
        const loudnormComputeTask = lightTaskQueue.add(async () => {
          return await audioProcessor.calculateLUFSSplit(fileName);
        });
        lufsCalculateTaskStatus.set(fileName, loudnormComputeTask);

        const loudnorm = await loudnormComputeTask;
        audioInfo.loudnorm = loudnorm;
        console.log("finished computing loudnorm for: ", fileName, loudnorm);
 
        lufsPersistentCache.set(fileName, audioInfo);
        lufsCalculateTaskStatus.delete(fileName); // 计算完成，关闭计算任务记录，以后可以直接从cache缓存读取

        // 电平信息后台持续计算，不要阻塞主线程，使用任务队列避免并发过多
        void heavyTaskQueue.add(async () => {
          const peakLevels = await audioProcessor.getAudioPeaks(fileName)
          audioInfo.peakLevels = peakLevels;
          lufsPersistentCache.set(fileName, audioInfo);
          console.log("peakLevels compute finished for: ", fileName);
        });
      }

      res.send(audioInfo); 
    } catch(e) {
      next(e);
    }
  }
)

module.exports = router;