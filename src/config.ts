import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { cloneDeep } from "lodash";

type NodeEnv = 'development' | 'production' | 'test';

const isUsePkg: boolean = Boolean(process.pkg);
const isFreezeConfigFile: boolean = Boolean(process.env.FREEZE_CONFIG_FILE);
const isDocker: boolean = Boolean(process.env.IS_DOCKER);
const nodeEnv: NodeEnv = (process.env.NODE_ENV as NodeEnv) || 'development';
export const configFolderDir: string = path.join(genDefaultDataPath(), 'config');
const configPath: string = path.join(configFolderDir, 'config.json');
import pjson from '../package.json';
import compareVersions from 'compare-versions';

// Before the following version, there is no version tracking
const versionWithoutVerTracking = '0.4.1';
// Before the following version, db path is using the absolute path in databaseFolderDir of config.json
const versionDbRelativePath = '0.5.8';

// 默认情况下 cover/sqlite/config目录在哪个文件夹
function genDefaultDataPath(): string {
  return isUsePkg ? path.join(process.execPath, '..') : path.join(__dirname, '..', '..');
}

interface RootFolder {
  name: string;
  path: string;
}

interface Config {
  version: string;
  production: boolean;
  dbBusyTimeout: number;
  checkUpdate: boolean;
  checkBetaUpdate: boolean;
  maxParallelism: number;
  rootFolders: RootFolder[];
  excludeFolderGlobs: string[];
  coverFolderDir: string;
  databaseFolderDir: string;
  lyricFolderDir: string;
  transcodeFolderDir: string;
  transcodeTempFolderDir: string;
  persistentLUFSCachePath: string;
  coverUseDefaultPath: boolean;
  dbUseDefaultPath: boolean;
  voiceWorkDefaultPath: string;
  auth: boolean;
  md5secret: string;
  jwtsecret: string;
  expiresIn: number;
  scannerMaxRecursionDepth: number;
  enableFileWatcher: boolean;
  pageSize: number;
  tagLanguage: string;
  retry: number;
  dlsiteTimeout: number;
  hvdbTimeout: number;
  retryDelay: number;
  httpProxyHost: string;
  httpProxyPort: number;
  listenPort: number;
  blockRemoteConnection: boolean;
  behindProxy: boolean;
  httpsEnabled: boolean;
  httpsPrivateKey: string;
  httpsCert: string;
  httpsPort: number;
  skipCleanup: boolean;
  enableGzip: boolean;
  rewindSeekTime: number;
  forwardSeekTime: number;
  offloadMedia: boolean;
  offloadStreamPath: string;
  offloadDownloadPath: string;
  enableIPV6: boolean;
  importantWorkTreeOption: string;
  transcodeKeepCount: number;
  kikoeruMetaServerUrl: string;
  metaCryptoKey: string;
  sqliteType?: "sqlite3" | "better-sqlite3" | "mysql";
  mysqlConnection?: {
    host: string; // like "192.168.1.1"
    port: number,
    user: string,
    password: string,
    database: string,
  }
}

function voiceWorkDefaultPath(): string {
  if (isDocker) {
    return '/usr/src/kikoeru/VoiceWork';
  } else {
    return path.join(genDefaultDataPath(), '..', 'VoiceWork');
  }
}

const defaultConfig: Config = {
  version: pjson.version,
  sqliteType: "sqlite3",
  production: nodeEnv === 'production' ? true : false,
  dbBusyTimeout: 1000,
  checkUpdate: true,
  checkBetaUpdate: false,
  maxParallelism: 16,
  rootFolders: [],
  excludeFolderGlobs: [
    "**/@eaDir/**",
  ],
  coverFolderDir: './covers',
  databaseFolderDir: './sqlite',
  lyricFolderDir: './sqlite/lyrics', // lyric folder reuse databaseFolderDir relative path, for instance: ./sqlite/lyrics
  transcodeFolderDir: "./sqlite/transcode",
  transcodeTempFolderDir: "./sqlite/transcode/temp",
  persistentLUFSCachePath: "./sqlite/LUFSCache.json",
  coverUseDefaultPath: false, // Ignores coverFolderDir if set to true
  dbUseDefaultPath: true, // Ignores databaseFolderDir if set to true
  voiceWorkDefaultPath: voiceWorkDefaultPath(),
  auth: nodeEnv === 'production' ? true : false,
  md5secret: crypto.randomBytes(32).toString('hex'),
  jwtsecret: crypto.randomBytes(32).toString('hex'),
  expiresIn: 2592000,
  scannerMaxRecursionDepth: 2,
  enableFileWatcher: false,
  pageSize: 12,
  tagLanguage: 'zh-cn',
  retry: 5,
  dlsiteTimeout: 10000,
  hvdbTimeout: 10000,
  retryDelay: 2000,
  httpProxyHost: '',
  httpProxyPort: 0,
  listenPort: 8888,
  blockRemoteConnection: false,
  behindProxy: false,
  httpsEnabled: false,
  httpsPrivateKey: 'kikoeru.key',
  httpsCert: 'kikoeru.crt',
  httpsPort: 8443,
  skipCleanup: false,
  enableGzip: true,
  rewindSeekTime: 5,
  forwardSeekTime: 30,
  offloadMedia: false,
  offloadStreamPath: '/media/stream/', // /media/stream/RJ123456/subdirs/track.mp3
  offloadDownloadPath: '/media/download/', // /media/download/RJ123456/subdirs/track.mp3
  enableIPV6: false, // 开启ipv6支持，根据历史记录，可能会有问题

  // 'off'，关闭快速展示重要文件夹
  // 'time:\\.mp3|\\.wav|\\.mp4$' 过滤显示对应文件
  // 'count:(mp3|wav|mp4)$' 过滤显示对应文件
  importantWorkTreeOption: 'count:(mp3|wav|mp4)$',
  transcodeKeepCount: 200, // 允许最多数量的转码文件数量
  kikoeruMetaServerUrl: "https://meta.number17.online",
  metaCryptoKey: "",
};

export let config: Config = readOrMakeConfig();

// 从本地读取config，或者创建一个默认config
function readOrMakeConfig(): Config {
  console.log(`readOrMakeConfig called, configPath: ${configPath}, configFolderDir: ${configFolderDir}`)
  // TODO: refactor global side effect
  if (!fs.existsSync(configPath)) {
    if (!fs.existsSync(configFolderDir)) {
      try {
        fs.mkdirSync(configFolderDir, { recursive: true });
      } catch(err) {
        console.error(` ! 在创建存放配置文件的文件夹时出错: ${err.message}`);
      }
    }
    return makeInitialConfig();
  } else {
    return readConfig();
  }
}

function makeInitialConfig(): Config {
  const makeConfig = fixSomeConfigParameter(defaultConfig);
  writeConfig(makeConfig);
  return makeConfig;
}

// 读取本地已有配置
function readConfig(): Config {
  const localConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  return fixSomeConfigParameter(localConfig);
};

// 把当前配置写入本地磁盘
function writeConfig(config: Config) {
  if (isFreezeConfigFile) {
    console.log("config is freezed, cannot write into it now");
    return;
  }
  fs.writeFileSync(configPath, JSON.stringify(config, null, "\t"));
}

// 更新内存中的配置信息，更新后会写入本地磁盘
export function setNewConfigValue(newConfigValues: Partial<Config>) {
  // 有的值不允许更新
  delete newConfigValues.production;
  delete newConfigValues.md5secret;
  delete newConfigValues.jwtsecret;
  if (nodeEnv === 'production' || config.production) {
    delete newConfigValues.auth;
  }

  // Merge config
  Object.assign(config, newConfigValues);
  writeConfig(config);
}

// 实时处理某些配置参数
// 有些值需要特殊处理，例如相对路径需要被处理成绝对路径
function fixSomeConfigParameter(inputConfig: Config): Config {
  const outputConfig = Object.assign({}, cloneDeep(defaultConfig), cloneDeep(inputConfig))

  // Support reading relative path
  // When config is saved in admin panel, it will still be stored as absolute path 
  if (!path.isAbsolute(outputConfig.coverFolderDir)) {
    outputConfig.coverFolderDir = path.join(genDefaultDataPath(), outputConfig.coverFolderDir);
    console.log(' coverFolderDir is changed to absolute: ', outputConfig.coverFolderDir);
  }

  console.log("input databaseFolderDir: ", outputConfig.databaseFolderDir);
  if (!path.isAbsolute(outputConfig.databaseFolderDir)) {
    console.log(' databaseFolderDir is not absolute');
    outputConfig.databaseFolderDir = path.join(genDefaultDataPath(), outputConfig.databaseFolderDir);
    console.log(' databaseFolderDir is changed to absolute: ', outputConfig.databaseFolderDir);
  }

  // Use ./covers and ./sqlite to override settings, ignoring corresponding fields in config
  if (outputConfig.coverUseDefaultPath) {
    outputConfig.coverFolderDir = path.join(genDefaultDataPath(), 'covers');
    console.log(' coverFolderDir is changed to default: ', outputConfig.coverFolderDir);
  }
  console.log(' dbUseDefaultPath: ', outputConfig.dbUseDefaultPath);
  if (outputConfig.dbUseDefaultPath) {
    outputConfig.databaseFolderDir = path.join(genDefaultDataPath(), 'sqlite');
    console.log(' databaseFolderDir is changed to default: ', outputConfig.databaseFolderDir);
  }

  // Use ./covers and ./sqlite to override settings, ignoring corresponding fields in config
  outputConfig.lyricFolderDir = path.join(outputConfig.databaseFolderDir, "lyrics");
  outputConfig.transcodeFolderDir = path.join(outputConfig.databaseFolderDir, "transcode");
  outputConfig.transcodeTempFolderDir = path.join(outputConfig.databaseFolderDir, "transcode", "temp");
  outputConfig.persistentLUFSCachePath = path.join(outputConfig.databaseFolderDir, "LUFSCache.json");

  console.log('Config: databaseFolderDir =', outputConfig.databaseFolderDir);
  console.log('Config: coverFolderDir =', outputConfig.coverFolderDir);

  if (nodeEnv === 'production' || outputConfig.production) {
    outputConfig.auth = true;
    outputConfig.production = true;
  }
  return outputConfig;
}

// 数据库文件迁移完成后，更新config的version信息
export function migrateConfigVersion() {
  if (config.version === pjson.version) return;
  setNewConfigValue({ version: pjson.version });
}

export function getSharedConfig() {
  return {
    rewindSeekTime: config.rewindSeekTime,
    forwardSeekTime: config.forwardSeekTime,
  };
}