import fs from 'fs';
const fsPromises = fs.promises;
import path from 'path';
import recursiveReaddir from 'recursive-readdir';
import iconv from 'iconv-lite';
import { orderBy } from 'natural-orderby';
import { joinFragments } from '../routes/utils/url';
import { config } from '../config';
import minimatch from 'minimatch';
import naturalCompare from 'natural-compare-lite';
import crypto from 'crypto';

// 注意 aiff 文件仅能在支持的平台上播放，例如safari浏览器、iOS原生客户端等，即使是apple上的chrome浏览器也无法播放aiff文件
const supportedMediaExtList = ['.mp3', '.ogg', '.opus', '.wav', '.aac', '.flac', '.webm', '.mp4', '.m4a', '.mka', '.aiff', '.avi'];
const supportedSubtitleExtList = ['.lrc', '.srt', '.ass', ".vtt"]; // '.ass' only support show on file list, not for play lyric
const supportedImageExtList = ['.jpg', '.jpeg', '.png', '.webp'];

import LimitPromise from 'limit-promise';
const limitP = new LimitPromise(config.maxParallelism); // 核心控制器
import util from 'util';
import { idNumberToCode } from './idConverter';
import { AnyFunction } from '../utils/types';
import child_process from 'child_process';
const execFile = util.promisify(child_process.execFile);

async function recursiveReaddirWithFilter(dir: string): Promise<string[]> {
  const files = await recursiveReaddir(dir);
  if (!config.excludeFolderGlobs) {
    return files;
  }

  const filteredFiles = files.filter((file) => 
    !config.excludeFolderGlobs.some((rule) => minimatch(file, rule))
  );

  return filteredFiles;
}

async function getAudioFileDuration(filePath: string) {
  try {
    // 默认环境中已经安装了ffprobe命令
    const { stdout } = await execFile('ffprobe', [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    const durationSecs = parseFloat(stdout);
    return durationSecs;
  } catch (err) {
    console.error(`get duration failed, file = ${filePath}`, err);
  }
  return NaN;
}
const getAudioFileDurationLimited = (filePath: string) => limitP.call(getAudioFileDuration, filePath);

// 是否包含字幕
// @param {String} dir Work directory (absolute).
async function isContainLyric(dir: string) {
  console.log("isContainLyric check dir: ", dir);
  const files = await recursiveReaddirWithFilter(dir);
  const lyricFiles = files.filter((file) => {
    const ext = path.extname(file).toLocaleLowerCase();
    return supportedSubtitleExtList.includes(ext);
  });
  console.log("isContainLyric check all files lenth = ", lyricFiles.length);
  return lyricFiles.length > 0;
}

// 从文件系统，抓取单个作品本地文件的杂项信息：
//  * 音频文件对应的时长
//  * TODO：文件hash
// work_id: number
// dir: string, absolute path
// return json object:
//  {
//    duration: {
//        // 注意：windows下，这个路径用 \ 分隔，其他系统下这里用 / 分隔
//      'relative/path/to/audio1.mp3': 334.23, // seconds
//      'relative/path/to/audio2.mp3': 34.3, // seconds
//      'relative/directory/to/audio2.wav': 34.23, // seconds
//    }
//  }
async function scrapeWorkMemo(dir: string, oldMemo: Record<string, unknown>) {
  const files = await recursiveReaddirWithFilter(dir);
  // Filter out any files not matching these extensions
  const oldMemoMtime: Record<string, number> = (oldMemo.mtime as Record<string, number>) || {};
  const oldMemoDuration: Record<string, number> = (oldMemo.duration as Record<string, number>) || {};
  const memo: { duration: Record<string, number>; isContainLyric: boolean; mtime: Record<string, number> } = { duration: {}, isContainLyric: false, mtime: {} };
  await Promise.all(files
    .filter((file) => {
      const ext = path.extname(file).toLowerCase();
      if (supportedSubtitleExtList.includes(ext)) {
        memo.isContainLyric = true;
      }
      return supportedMediaExtList.includes(ext);
    }) // filter
    .map((file) => ({
        fullPath: file,
        shortPath: file.replace(path.join(dir, '/'), '') // 注意这里replace根本没起作用...
      })
    ) // map
    .map(async (fileDict) => {
      const fstat = fs.statSync(fileDict.fullPath);
      const newMTime = Math.round(fstat.mtime.getTime());
      const oldMTime = oldMemoMtime[fileDict.shortPath];
      const oldDuration = oldMemoDuration[fileDict.shortPath];
      
      if (oldMTime === undefined // 音频文件是新增的
        || oldDuration === undefined // 此前没有更新过这个文件的duration
        || oldMTime !== newMTime // 或者音频文件的最后修改时间和之前的memo记录不一致，说明文件有修改
      ) { // 更新duration和mtime
        console.log(`update data on file: ${fileDict.fullPath}, fstate.mtime: ${fstat.mtime.getTime()}, `);
        memo.mtime[fileDict.shortPath] = newMTime;
        const duration = await getAudioFileDurationLimited(fileDict.fullPath);
        if (! isNaN(duration) && typeof(duration) === 'number') {
          memo.duration[fileDict.shortPath] = duration;
        }
      } else { // 使用老的文件信息
        memo.mtime[fileDict.shortPath] = oldMTime;
        memo.duration[fileDict.shortPath] = oldDuration;
      }
    }) // map get duration
  ); // Promise.all
  return memo;
}

/**
 * Returns list of playable tracks in a given folder. Track is an object
 * containing 'title', 'subtitle' and 'hash'.
 * @param {Number} id Work identifier. Currently, RJ/RE code.
 * @param {String} dir Work directory (absolute).
 * @param {readMemo} at least a empty object, or { duration: { "relative/path/audio.mp3": 33, "audio2.mp3": 22 }} for storage audio file duration
 */
const getTrackList = async function (id: number, dir: string, readMemo: { duration?: Record<string, number> }) {
  try {
    const files = await recursiveReaddirWithFilter(dir);
    // Filter out any files not matching these extensions
    const filteredFiles = files.filter((file) => {
      const ext = path.extname(file).toLowerCase();

      return (
        supportedMediaExtList.includes(ext)
        || supportedSubtitleExtList.includes(ext)
        || supportedImageExtList.includes(ext)
        || ext === '.txt'
        || ext === '.pdf'
      );
    });

    const mappedFiles = filteredFiles.map((file) => {
      const shortFilePath = file.replace(path.join(dir, '/'), ''); // 注意这里replace根本没起作用...
      const dirName = path.dirname(shortFilePath);

      return {
        title: path.basename(file),
        subtitle: dirName === '.' ? null : dirName,
        ext: path.extname(file).toLowerCase(),
        fullPath: file, // 给后面获取音频时长提供文件的全路径
        shortFilePath,
      };
    });
    // Sort by folder and title
    const sortedFiles = orderBy(mappedFiles, [v => v.subtitle, v => v.title, v => v.ext]);

    // Add hash to each file
    const sortedHashedFiles = sortedFiles.map(
      (file, index) => ({
        title: file.title,
        subtitle: file.subtitle,
        hash: `${id}/${index}`,
        ext: file.ext,
        fullPath: file.fullPath, // 给后面获取音频时长提供文件的全路径
        shortFilePath: file.shortFilePath,
        duration: undefined as number | undefined,
      }),
    );

    const durationMemo = readMemo.duration ?? { /* fallback */ };
    // add duration for each audio 
    const filesAddAudioDuration = await Promise.all(sortedHashedFiles.map(async (file) => {
      if (supportedMediaExtList.includes(file.ext) && (undefined !== durationMemo[file.shortFilePath])) {
        file.duration = durationMemo[file.shortFilePath];
      }
      // 移除fullPath信息
      delete file.fullPath;
      delete file.shortFilePath;

      return file;
    }));

    return filesAddAudioDuration;
  } catch (err) {
    console.log('getTracList error = ', err);
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`Failed to get tracklist from disk: ${err}`);
  }
};

// 切分文件夹路径，"a/b/c\d\f" => ["a", "b", "c", "d", "f"]
function splitPathFolders(path: string) {
  return path ? path.split(/\/|\\/) : [];
}

/**
 * 转换成树状结构
 * @param {Array} tracks 
 * @param {String} workTitle 
 */
const toTree = (tracks: Array<{ title: string; subtitle: string | null; hash: string; ext: string; duration?: number }>, workTitle: string, workDir: string, rootFolder: { name: string; path: string }) => {
  const tree: TreeNode[] = [];

  // 插入文件夹
  tracks.forEach((track: TrackItem) => {
    let fatherFolder = tree;
    const folderList = splitPathFolders(track.subtitle);
    folderList.forEach((folderName: string) => {
      const index = fatherFolder.findIndex(item => item.type === 'folder' && item.title === folderName);
      if (index === -1) {
        fatherFolder.push({
          type: 'folder',
          title: folderName,
          children: []
        });
      }
      fatherFolder = fatherFolder.find(item => item.type === 'folder' && item.title === folderName).children;
    });
  });

  // 插入文件
  tracks.forEach((track: TrackItem) => {
    let fatherFolder = tree;
    const folderList = splitPathFolders(track.subtitle);
    folderList.forEach((folderName: string) => {
      fatherFolder = fatherFolder.find(item => item.type === 'folder' && item.title === folderName).children;
    });

    // Path controlled by config.offloadMedia, config.offloadStreamPath and config.offloadDownloadPath
    // If config.offloadMedia is enabled, by default, the paths are:
    // /media/stream/VoiceWork/RJ123456/subdirs/track.mp3
    // /media/download//VoiceWork/RJ123456/subdirs/track.mp3
    //
    // If the folder is deeper:
    // /media/stream/VoiceWork/second/RJ123456/subdirs/track.mp3
    // /media/download/VoiceWork/second/RJ123456/subdirs/track.mp3
    let offloadStreamUrl = joinFragments(config.offloadStreamPath, rootFolder.name, workDir, track.subtitle || '', track.title);
    let offloadDownloadUrl = joinFragments(config.offloadDownloadPath, rootFolder.name, workDir, track.subtitle || '', track.title);
    if (process.platform === 'win32') {
      offloadStreamUrl = offloadStreamUrl.replace(/\\/g, '/');
      offloadDownloadUrl = offloadDownloadUrl.replace(/\\/g, '/');
    }
  
    const textBaseUrl = '/api/media/stream/';
    const mediaStreamBaseUrl = '/api/media/stream/';
    const mediaDownloadBaseUrl = '/api/media/download/';
    const textStreamBaseUrl = textBaseUrl + track.hash;    // Handle charset detection internally with jschardet
    const textDownloadBaseUrl = config.offloadMedia ? offloadDownloadUrl : mediaDownloadBaseUrl + track.hash;
    const mediaStreamUrl = config.offloadMedia ? offloadStreamUrl : mediaStreamBaseUrl + track.hash;
    const mediaDownloadUrl = config.offloadMedia ? offloadDownloadUrl : mediaDownloadBaseUrl + track.hash;

    if (track.ext === '.txt' || track.ext === '.lrc' || track.ext === '.srt' || track.ext === '.ass' || track.ext === '.vtt') {
      fatherFolder.push({
        type: 'text',
        hash: track.hash,
        title: track.title,
        subtitle: track.subtitle,
        workTitle,
        mediaStreamUrl: textStreamBaseUrl,
        mediaDownloadUrl: textDownloadBaseUrl
      });
    } else if (track.ext === '.jpg' || track.ext === '.jpeg' || track.ext === '.png' || track.ext === '.webp' ) {
      fatherFolder.push({
        type: 'image',
        hash: track.hash,
        title: track.title,
        subtitle: track.subtitle,
        workTitle,
        mediaStreamUrl,
        mediaDownloadUrl
      });
    } else if (track.ext === '.pdf') {
      fatherFolder.push({
        type: 'other',
        hash: track.hash,
        title: track.title,
        subtitle: track.subtitle,
        workTitle,
        mediaStreamUrl,
        mediaDownloadUrl
      });
    } else {
      fatherFolder.push({
        type: 'audio',
        hash: track.hash,
        title: track.title,
        subtitle: track.subtitle,
        duration: track.duration,
        workTitle,
        mediaStreamUrl,
        mediaDownloadUrl
      });
    }
  });

  return tree;
};

// 将全角数字转换为半角数字
function fullWidthToHalfWidth(str: string) {
  return str.replace(/[\uFF10-\uFF19]/g, (char: string) =>
      String.fromCharCode(char.charCodeAt(0) - 0xfee0)
  );
}

// 对toTree返回的树形结构中的文件、文件夹进行自然排序，保持文件夹在前面，文件在后的顺序。
// 原地修改
// 解决类似 audio_1、audio_2、audio_11 的自然排序问题，
//   默认排序成：audio_1、audio_11、audio_2
//   使其变成：audio_1、audio_2、audio_11
function naturalSortTree(tree: Array<{ type: string; title: string; children?: TreeNode[] }>) {
  const folders = tree.filter((item) => item.type === 'folder');
  const files = tree.filter((item) => item.type !== 'folder');

  function naturalSortItem(itemA: { title: string }, itemB: { title: string }) {
    return naturalCompare(fullWidthToHalfWidth(itemA.title), fullWidthToHalfWidth(itemB.title));
  }

  folders.sort(naturalSortItem);
  files.sort(naturalSortItem);

  // 递归处理自文件夹
  folders.forEach((item) => naturalSortTree(item.children!));

  tree.splice(0, tree.length, ...folders, ...files);
}

// 根据toTree的返回结构，找到其中音频数量最多的文件夹
// tree: object returned from toTree
// importantOption: 'off', 'time:mp3,wav,mp4', 'count:mp3,wav,mp4,flac'
// memo: { duration: {"path/a.mp3": 34, "path_another/b.mp3": 10.3 }} // seconds of each path file
// return pathArr
function getMaxAudioFileFolderForExtensions(tree: TreeNode[], importantOption: string) {

  if (importantOption == 'off') {
    // option is off, just return empty
    return [];
  }

  const arr = importantOption.split(':', 2);
  if (arr.length != 2) {
    console.error("重要文件夹配置项无效，配置不全：", importantOption);
    return [];
  }

  const mode = arr[0]; // time or count
  if (!['time', 'count'].includes(mode)) {
    console.error("重要文件夹配置项模式异常：", importantOption);
    return [];
  }

  let fileRegex = null;
  try {
    fileRegex = RegExp(arr[1], 'i'); // 忽略大小写
  } catch(e) {
    console.error("重要文件夹配置正则匹配创建失败，", importantOption, e);
    return [];
  }
  const keyMetric = (fileItem: { subtitle: string | null; title: string; duration?: number }) => { // 计算文件权重
    // 路径匹配时，保证被测试路径统一用 /
    if (fileRegex.test(path.join(fileItem.subtitle || "", fileItem.title).replaceAll('\\', '/'))) {
      if (mode == 'count') return 1;
      else if (mode == 'time') {
        return fileItem.duration || 1;
      }
    }
    return 0;
  };

  const [pathArr] = getMaxAudioFileFolder(tree, keyMetric);

  return pathArr;
}

// 找到以一个extension结尾的文件数量最多的文件夹，返回path路径，如果没有对应文件，则返回null
// keyMetric，传入文件的路径，包含上层文件夹，到作品根目录
// return newMaxPathArr, count
function getMaxAudioFileFolder(tree: TreeNode[], keyMetric: (item: { subtitle?: string | null; title: string; duration?: number }) => number): [string[], number] {
  let returnPathArr: string[] = [];

  let localMetric = 0;
  for (const item of tree.filter((item) => item.type != 'folder')) {
    localMetric += keyMetric(item);
  }

  let maxCount = localMetric;
  for (const subFolderTree of tree.filter((item) => item.type == 'folder')) {
    if (!subFolderTree.children) break;
    const [subTreePathArr, subCount] = getMaxAudioFileFolder(subFolderTree.children, keyMetric);
    if (subCount > maxCount) {
      returnPathArr = [subFolderTree.title, ...subTreePathArr];
      maxCount = subCount;
    }
  }
  return [returnPathArr, maxCount];
}

// 给toTree返回的数据，设置关键文件夹路径标识，
// 如果是关键文件夹，就加上important key = true，
// 用于快速展示音频数量最多的文件夹属性。
function assignImportantPathFlag(tree: TreeNode[], importantPathArr: string[]) {
  if (importantPathArr.length <= 0) return;
  for (const subTree of tree.filter((item) => item.type == 'folder')) {
    if (subTree.title == importantPathArr[0]) {
      subTree.important = true;
      assignImportantPathFlag(subTree.children, importantPathArr.slice(1));
    }
  }
}

// 修复rawCode，正确番号应该是8或6位，有的时候番号出现7位，尝试修复这些位数不对的番号
const fixRegex = /^([a-zA-Z]{2})(\d*)$/;
function tryNormalizeCode(rawCode: string) {
  const result = fixRegex.exec(rawCode);
  if (!result) throw new Error(`${rawCode} is not a valide code for dlsite`);

  let type = result[1];
  let digits = result[2];
  if (digits.length < 6) {
    while(digits.length < 6) { digits = "0".concat(digits); }
  } else if (6 < digits.length && digits.length < 8) {
    while(digits.length < 8) { digits = "0".concat(digits); }
  }
  const returnCode = `${type}${digits}`;
  console.log("normalize ", rawCode, " to ", returnCode);
  return returnCode;
}

/**
 * 返回一个成员为指定根文件夹下所有包含 RJ 号的音声文件夹对象的数组，
 * CC开头的是自定义作品，默认支持8位数字，
 * 音声文件夹对象 { relativePath: '相对路径', rootFolderName: '根文件夹别名', id: '音声ID' }
 * @param {Object} rootFolder 根文件夹对象 { name: '别名', path: '绝对路径' }
 */
const codeRegex = /((RJ|BJ|VJ|CC)\d+)/i;
function isWorkFolderName(folderName: string) {
  return codeRegex.test(folderName);
}
function matchWorkCode(folderName: string) {
  const match = folderName.match(codeRegex);
  return match ? match[1].toUpperCase() : null;
}
// 结合 isWorkFolderName和matchWorkCode对一个连续的路径进行匹配，返回第一个匹配到的RJ号或CC号
function tryMatchWorkCodeFromTopPath(relativePath: string) {
  const parts = relativePath.split(path.sep);
  for (const part of parts) {
    if (isWorkFolderName(part)) {
      const code = matchWorkCode(part);
      const codeIndex = parts.indexOf(part);
      const codeFolderPath = parts.slice(0, codeIndex + 1).join(path.sep);
      return { code, codeFolderPath };
    }
  }
  return null;
}

// 根据 root_folder name 获取作品的绝对路径
function getWorkActualPath(rootFolderName: string, relativePath: string) {
  const rootFolder = config.rootFolders.find(rf => rf.name === rootFolderName);
  if (!rootFolder) {
    throw new Error(`找不到对应的 rootFolder: ${rootFolderName}`);
  }
  return path.join(rootFolder.path, relativePath);
}

export interface ScanFolder {
  absolutePath: string;
  relativePath: string;
  rootFolderName: string;
  code: string;
}
interface MiniConsole {
  log: AnyFunction;
  info: AnyFunction;
  debug: AnyFunction;
  warn: AnyFunction;
  error: AnyFunction;
}

/** Tree node used by toTree */
interface TreeNode {
  type: 'folder' | 'text' | 'image' | 'other' | 'audio';
  title: string;
  subtitle?: string | null;
  hash?: string;
  duration?: number;
  workTitle?: string;
  mediaStreamUrl?: string;
  mediaDownloadUrl?: string;
  children?: TreeNode[];
  important?: boolean;
}

/** Input track item for toTree */
interface TrackItem {
  title: string;
  subtitle: string | null;
  hash: string;
  ext: string;
  duration?: number;
}
async function* getFolderList(rootFolder: { name: string; path: string }, current = '', depth = 0, logger: MiniConsole = console ): AsyncGenerator<ScanFolder> { // 异步生成器函数 async function*() {}
  // 浅层遍历
  const folders = await fs.promises.readdir(path.join(rootFolder.path, current));    

  for (const folder of folders) {
    const absolutePath = path.resolve(rootFolder.path, current, folder);
    const relativePath = path.join(current, folder);

    try {
     
      if ((await fs.promises.stat(absolutePath)).isDirectory()) { // 检查是否为文件夹
          if (isWorkFolderName(folder)) { // 检查文件夹名称中是否含有RJ号
            // Found a work folder, don't go any deeper.
            yield {
              absolutePath,
              relativePath,
              rootFolderName: rootFolder.name,
              code: tryNormalizeCode(matchWorkCode(folder).toUpperCase())
            };
          } else if (depth + 1 < config.scannerMaxRecursionDepth) {
            // 若文件夹名称中不含有RJ号，就进入该文件夹内部
            // Found a folder that's not a work folder, go inside if allowed.
            yield* getFolderList(rootFolder, relativePath, depth + 1);
          }
        }
    } catch (err) {
      if (err.code === 'EPERM') {
        if (err.path && !err.path.endsWith('System Volume Information')) {
          logger.error(` ! 无法访问 ${err.path}`);
        }
      } else {
        throw err;
      }
    }
  }
}

/**
 * Deletes a work's cover image from disk.
 * @param {String} rjcode Work RJ code (only the 6 digits, zero-padded).
 */
function deleteCoverImageFromDisk(rjcode: string) {
  const types = ['main', 'sam', '240x240', '360x360'];
  types.forEach(type => {
    // force: true 表示文件不存在时静默忽略，避免对未保存过该尺寸封面的作品抛 ENOENT
    fs.rmSync(path.join(config.coverFolderDir, `${rjcode}_img_${type}.jpg`), { force: true });
  });
}

/**
 * Saves cover image to disk.
 * @param {ReadableStream} stream Image data stream.
 * @param {String} rjcode Work RJ code (only the 6 digits, zero-padded).
 * @param {String} types img type: ('main', 'sam', 'sam@2x', 'sam@3x', '240x240', '360x360').
 */
const saveCoverImageToDisk = (buffer: Buffer, rjcode: string, type: string) => new Promise<void>((resolve, reject) => {
  // TODO: don't assume image is a jpg?
  try {
    // 确保目录存在
    if (!fs.existsSync(config.coverFolderDir)) {
      fs.mkdirSync(config.coverFolderDir, { recursive: true });
    }
    
    const filePath = path.join(config.coverFolderDir, `${rjcode}_img_${type}.jpg`);
    fs.writeFile(filePath, buffer, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  } catch (err) {
    reject(err);
  }
});

// workDir the directory to be fixed
async function fixGBKShiftJISEncodingBug(workDir: string) {
  // console.log("fix gbk shift-jis encoding bug dir: ", workDir)
  const subItems = await fsPromises.readdir(workDir);
  for (let item of subItems) {
    const absItem = path.join(workDir, item);
    const stat = fs.lstatSync(absItem);

    if (stat.isDirectory()) {
      await fixGBKShiftJISEncodingBug(absItem);
    }

    // fix name
    const buf = iconv.encode(item, 'gbk');
    const newName = iconv.decode(buf, 'shift-jis');
    await fsPromises.rename(absItem, path.join(workDir, newName));
  }
}


function editDistance(s1: string, s2: string) {
  s1 = s1.toLowerCase();
  s2 = s2.toLowerCase();

  var costs = [];
  for (var i = 0; i <= s1.length; i++) {
    var lastValue = i;
    for (var j = 0; j <= s2.length; j++) {
      if (i == 0)
        costs[j] = j;
      else {
        if (j > 0) {
          var newValue = costs[j - 1];
          if (s1.charAt(i - 1) != s2.charAt(j - 1))
            newValue = Math.min(Math.min(newValue, lastValue),
              costs[j]) + 1;
          costs[j - 1] = lastValue;
          lastValue = newValue;
        }
      }
    }
    if (i > 0)
      costs[s2.length] = lastValue;
  }
  return costs[s2.length];
}

// return [similarity in 0.0~1.0, editDistance]
function similarity(s1: string, s2: string): [number, number] {
  let longer = s1;
  let shorter = s2;
  if (s1.length < s2.length) {
    longer = s2;
    shorter = s1;
  }
  const longerLength = longer.length;
  if (longerLength == 0) {
    return [1.0, 0];
  }

  const ed = editDistance(longer, shorter);
  return [(longerLength - ed) / parseFloat(String(longerLength)), ed];
}

function bidirectionSimilarity(s1: string, s2: string) {
  let longer = s1;
  let shorter = s2;
  if (s1.length < s2.length) {
    longer = s2;
    shorter = s1;
  }
  const longerLength = longer.length;
  const shorterLength = shorter.length;

  if (longerLength == 0) {
    return 1.0;
  }

  const buf = Array(longerLength).fill(0);
  for (let i = 0; i < shorterLength; ++i) {
    if (longer[i] == shorter[i]) buf[i]++;
    if (longer[longerLength - i - 1] == shorter[shorterLength - i - 1]) buf[longerLength - i]++;
  }

  const samePortion = buf.reduce((acc, x) => acc + (x == 0 ? 0 : 1), 0);
  const value =  samePortion / shorterLength;
  return value;
}

// return match level
// audioName: 无扩展明的音频文件名
// lyricName: 无扩展明的歌词文件名
// return -1 表示肯定不匹配
function audioLyricMatchLevel(audioName: string, lyricName: string) {
  if (audioName === lyricName) return 0; // 完全相等
  else if (audioName.includes(lyricName)) return 1;

  // 针对SEなし SEなし 这类文件名进行处理
  const opposition = /(あり|なし)/g, oppositionPlaceholder = "<o><p><o>";
  if (audioName.replace(opposition, oppositionPlaceholder) === lyricName.replace(opposition, oppositionPlaceholder)) {
    return 1;
  }

  // 去掉文件名中所有的数字后，检查字符串是否一致，
  // 如果一致，说明两个文件名只有数字不同，不进行任何相似度判断
  // 直接判定为不同的两个文件
  const digitDetector = /\d/g;
  if (digitDetector.test(audioName) && digitDetector.test(lyricName) && audioName.replace(digitDetector, "") === lyricName.replace(digitDetector, "")) {
    return -1;
  }

  const [sim, ed] = similarity(audioName, lyricName);
  if (audioName.length == lyricName.length && ed <= 2) {
    // 如果两个字符串长度一样，编辑距离相差小于2，则认为两者是仅序号不同的文件，将其判定为不匹配的音频和字幕
    return -1;
  }

  // 相似度判断
  if (sim > 0.8) return 2;
  else if (bidirectionSimilarity(audioName, lyricName) > 0.9) return 3;

  return -1;
}

// 数据库中的json数据，在sqlite、mysql中处理不一致，
// sqlite返回的是json字符串，mysql返回结果则是parse号的js object，
// 这里统一处理，如果是字符串，则parse成object，否则直接返回
function ensureIsJsonObject(stringOrObject: unknown): Record<string, unknown> {
  if (typeof(stringOrObject) === "string") {
    return JSON.parse(stringOrObject);
  }
  return stringOrObject as Record<string, unknown>;
}

function formatSeconds(seconds: number, showMillis = false) {
  const hours = Math.floor(seconds / 3600);
  const h = `${hours}`;
  const m = `${Math.floor(seconds / 60) % 60}`.padStart(2, "0");
  const s = `${Math.floor(seconds) % 60}`.padStart(2, "0");

  let ms = Math.floor(seconds * 1000) % 1000;
  let mss = showMillis ? "." + `${ms}`.padStart(3, "0") : "";

  return hours === 0
    ? m + ":" + s + mss
    : h + ":" + m + ":" + s + mss;
}

// type: 'main', 'sam', '240x240', '360x360'
// currentUsing: 用以区分原始图像和现在正在使用的图像，用户自定义封面图像后，可以通过currentUsing=false来获取原本的封面图像，方便恢复
function getCoverPath(workId: number | string, type: string, currentUsing=true) {
  const rjcode = idNumberToCode(workId);
  const usingTag = currentUsing ? "" : "_origin";
  return path.join(config.coverFolderDir, `${rjcode}_img_${type}${usingTag}.jpg`);
}

// return false if mkdir failed
// if already exists, just return true
// if mkdir success, return true
function ensureDir(dirPath: string) {
  if (!fs.existsSync(dirPath)) {
    try {
      fs.mkdirSync(dirPath, { recursive: true });
    } catch(err) {
      console.error("ensureDir failed: ", err);
      return false;
    }
  }
  return true;
}

function genUniqueRandomName() {
  return `${crypto.randomBytes(6).toString('hex')}_${Date.now()}`;
}

function parseSafeInt(strOrAnyThing: string, defaultValue=0) {
  if (typeof(strOrAnyThing) !== 'string') {
    return defaultValue;
  }

  try {
    return parseInt(strOrAnyThing);
  } catch {
    return defaultValue;
  }
}

// async sleep ms
async function asleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 将字节数转换为易读的格式 (KB, MB, GB, TB, PB)
 * @param {number} bytes - 字节数
 * @param {number} decimals - 小数点后位数，默认2位
 * @returns {string} 格式化后的字符串
 */
function formatBytes(bytes: number, decimals = 0) {
  if (bytes === 0) return '0 Bytes';
  
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
  
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  
  return parseFloat((bytes / Math.pow(k, i)).toFixed(decimals)) + ' ' + sizes[i];
}

export {
  isContainLyric,
  getTrackList,
  toTree,
  naturalSortTree,
  getFolderList,
  deleteCoverImageFromDisk,
  saveCoverImageToDisk,
  scrapeWorkMemo,
  fixGBKShiftJISEncodingBug,
  supportedMediaExtList,
  audioLyricMatchLevel,
  ensureIsJsonObject,
  formatSeconds,
  getCoverPath,
  getMaxAudioFileFolderForExtensions,
  assignImportantPathFlag,
  genUniqueRandomName,
  ensureDir,
  parseSafeInt,
  asleep,
  formatBytes,
  isWorkFolderName,
  matchWorkCode,
  tryMatchWorkCodeFromTopPath,
  getWorkActualPath,
};