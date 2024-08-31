const express = require('express');
const router = express.Router();
const { config } = require('../config');
const db = require('../database/db');
const { param } = require('express-validator');
const fs = require('fs');
const path = require('path');
const jschardet = require('jschardet');
const { getTrackList, supportedMediaExtList, audioLyricMatchLevel, ensureIsJsonObject } = require('../filesystem/utils');
const { joinFragments } = require('./utils/url')
const { isValidRequest } = require('./utils/validate')
const jimp = require("jimp")
const iconv = require('iconv-lite');
const { parseLrc, parseSrtOrVtt } = require('../filesystem/lyricParser');
const { AILyricTaskStatus } = require('../common');

const supportedLyricExtensions = [".lrc", ".srt", ".vtt"];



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

        // 歌词和音频文件的文件夹路径不同的情况下，matchLeve稍微增加一点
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

module.exports = router;