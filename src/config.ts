const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
import { cloneDeep } from "lodash";

type NodeEnv = 'development' | 'production' | 'test';

const isUsePkg: boolean = Boolean(process.pkg);


const isFreezeConfigFile: boolean = Boolean(process.env.FREEZE_CONFIG_FILE);
const isDocker: boolean = Boolean(process.env.IS_DOCKER);
const nodeEnv: NodeEnv = (process.env.NODE_ENV as NodeEnv) || 'development';
export const configFolderDir: string = path.join(genDefaultDataPath(), 'config');
const configPath: string = path.join(configFolderDir, 'config.json');
const pjson = require('../package.json');
const compareVersions = require('compare-versions');

// Before the following version, there is no version tracking
const versionWithoutVerTracking = '0.4.1';
// Before the following version, db path is using the absolute path in databaseFolderDir of config.json
const versionDbRelativePath = '0.5.8';

function genDefaultDataPath(): string {
  return isUsePkg ? path.join(process.execPath, '..', '..') : path.join(__dirname, '..', '..');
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

export let config: Config = cloneDeep(defaultConfig);

function initConfig(writeConfigToFile: boolean = !isFreezeConfigFile): Config {
  const makeConfig = computeConfigPath(cloneDeep(defaultConfig));
  if (writeConfigToFile) {
    fs.writeFileSync(configPath, JSON.stringify(makeConfig, null, "\t"));
  }
  return makeConfig;
}

export function setConfig(newConfig: Partial<Config>, writeConfigToFile: boolean = !isFreezeConfigFile) {
  // Prevent changing some values, overwrite with old ones
  newConfig.production = config.production;
  if (nodeEnv === 'production' || config.production) {
    newConfig.auth = true;
  }
  newConfig.md5secret = config.md5secret;
  newConfig.jwtsecret = config.jwtsecret;

  // Merge config
  config = Object.assign(config, newConfig);
  if (writeConfigToFile) {
    fs.writeFileSync(configPath, JSON.stringify(config, null, "\t"));
  }
}

// Get or use default value
function readConfig(): Config {
  const localConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  for (let key in defaultConfig) {
    if (!localConfig.hasOwnProperty(key)) {
      if (key === 'version') {
        localConfig['version'] = versionWithoutVerTracking;
      } else {
        localConfig[key] = defaultConfig[key];
      }
    }
  }
  return computeConfigPath(localConfig);
};

function computeConfigPath(inputConfig: Config): Config {
  const outputConfig = cloneDeep(inputConfig);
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

// Migrate config
export function updateConfig(writeConfigToFile: boolean = !isFreezeConfigFile) {
  let cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  let countChanged = 0;
  for (let key in defaultConfig) {
    if (!cfg.hasOwnProperty(key)) {
      console.log('写入设置', key);
      cfg[key] = defaultConfig[key];
      countChanged += 1;
    }
  }

  if (compareVersions.compare(cfg.version, versionDbRelativePath, '<')) {
    console.log('数据库位置已设置为程序目录下的sqlite文件夹');
    console.log('如需指定其它位置，请阅读0.6.0-rc.0更新说明');
  }

  if (countChanged || cfg.version !== pjson.version) {
    cfg.version = pjson.version;
    setConfig(cfg, writeConfigToFile);
  }
}

export function getSharedConfig() {
  return {
    rewindSeekTime: config.rewindSeekTime,
    forwardSeekTime: config.forwardSeekTime,
  };
}

// This part runs when the module is initialized
// TODO: refactor global side effect
if (!fs.existsSync(configPath)) {
  if (!fs.existsSync(configFolderDir)) {
    try {
      fs.mkdirSync(configFolderDir, { recursive: true });
    } catch(err) {
      console.error(` ! 在创建存放配置文件的文件夹时出错: ${err.message}`);
    }
  }
  const writeConfigToFile = !isFreezeConfigFile;
  config = initConfig(writeConfigToFile);
} else {
  config = readConfig();
}
