const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const isUsePkg: boolean = !!process.pkg;
export const configFolderDir: string = isUsePkg ? path.join(process.execPath, '..', 'config') : path.join(__dirname, 'config');
const configPath: string = path.join(configFolderDir, 'config.json');
const pjson = require('./package.json');
const compareVersions = require('compare-versions');

// Before the following version, there is no version tracking
const versionWithoutVerTracking = '0.4.1';
// Before the following version, db path is using the absolute path in databaseFolderDir of config.json
const versionDbRelativePath = '0.5.8';

interface Config {
  version: string;
  production: boolean;
  dbBusyTimeout: number;
  checkUpdate: boolean;
  checkBetaUpdate: boolean;
  maxParallelism: number;
  rootFolders: Array<{ name: string; path: string }>;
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
  [key: string]: any;
}

export let config: Config = {} as Config;

const voiceWorkDefaultPath = (): string => {
  if (process.env.IS_DOCKER) {
    return '/usr/src/kikoeru/VoiceWork';
  } else if (isUsePkg) {
    return path.join(process.execPath, '..', 'VoiceWork');
  } else {
    return path.join(__dirname, 'VoiceWork');
  }
}

const defaultConfig: Config = {
  version: pjson.version,
  production: process.env.NODE_ENV === 'production' ? true : false,
  dbBusyTimeout: 1000,
  checkUpdate: true,
  checkBetaUpdate: false,
  maxParallelism: 16,
  rootFolders: [],
  excludeFolderGlobs: [
    "**/@eaDir/**",
  ],
  coverFolderDir: isUsePkg ? path.join(process.execPath, '..', 'covers') : path.join(__dirname, 'covers'),
  databaseFolderDir: isUsePkg ? path.join(process.execPath, '..', 'sqlite') : path.join(__dirname, 'sqlite'),
  lyricFolderDir: "", // lyric folder reuse databaseFolderDir relative path, for instance: ./sqlite/lyrics
  coverUseDefaultPath: false, // Ignores coverFolderDir if set to true
  dbUseDefaultPath: true, // Ignores databaseFolderDir if set to true
  voiceWorkDefaultPath: voiceWorkDefaultPath(),
  auth: process.env.NODE_ENV === 'production' ? true : false,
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
  transcodeFolderDir: "",
  transcodeTempFolderDir: "",
  persistentLUFSCachePath: "",
};
defaultConfig.lyricFolderDir = path.join(defaultConfig.databaseFolderDir, "lyrics");
defaultConfig.transcodeFolderDir = path.join(defaultConfig.databaseFolderDir, "transcode");
defaultConfig.persistentLUFSCachePath = path.join(defaultConfig.databaseFolderDir, "LUFSCache.json");
defaultConfig.transcodeTempFolderDir = path.join(defaultConfig.databaseFolderDir, "transcode", "temp");

const initConfig = (writeConfigToFile: boolean = !process.env.FREEZE_CONFIG_FILE): void => {
  config = Object.assign(config, defaultConfig);
  if (writeConfigToFile) {
    fs.writeFileSync(configPath, JSON.stringify(defaultConfig, null, "\t"));
  }
}

export const setConfig = (newConfig: Partial<Config>, writeConfigToFile: boolean = !process.env.FREEZE_CONFIG_FILE): void => {
  // Prevent changing some values, overwrite with old ones
  (newConfig as any).production = config.production;
  if (process.env.NODE_ENV === 'production' || config.production) {
    (newConfig as any).auth = true;
  }
  (newConfig as any).md5secret = config.md5secret;
  (newConfig as any).jwtsecret = config.jwtsecret;

  // Merge config
  config = Object.assign(config, newConfig);
  if (writeConfigToFile) {
    fs.writeFileSync(configPath, JSON.stringify(config, null, "\t"));
  }
}

// Get or use default value
const readConfig = (): void => {
  config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  for (let key in defaultConfig) {
    if (!config.hasOwnProperty(key)) {
      if (key === 'version') {
        config['version'] = versionWithoutVerTracking;
      } else {
        config[key] = (defaultConfig as any)[key];
      }
    }
  }

  // Support reading relative path
  // When config is saved in admin panel, it will still be stored as absolute path 
  if (!path.isAbsolute(config.coverFolderDir)) {
    config.coverFolderDir = isUsePkg ? path.join(process.execPath, '..', config.coverFolderDir) : path.join(__dirname, config.coverFolderDir);
  }
  if (!path.isAbsolute(config.databaseFolderDir)) {
    config.databaseFolderDir = isUsePkg ? path.join(process.execPath, '..', config.databaseFolderDir) : path.join(__dirname, config.databaseFolderDir);
  }

  // Use ./covers and ./sqlite to override settings, ignoring corresponding fields in config
  if (config.coverUseDefaultPath) {
    config.coverFolderDir = isUsePkg ? path.join(process.execPath, '..', 'covers') : path.join(__dirname, 'covers');
  }
  if (config.dbUseDefaultPath) {
    config.databaseFolderDir = isUsePkg ? path.join(process.execPath, '..', 'sqlite') : path.join(__dirname, 'sqlite');
  }

  // Use ./covers and ./sqlite to override settings, ignoring corresponding fields in config
  config.lyricFolderDir = path.join(config.databaseFolderDir, "lyrics");
  config.transcodeFolderDir = path.join(config.databaseFolderDir, "transcode");
  config.transcodeTempFolderDir = path.join(config.databaseFolderDir, "transcode", "temp");
  config.persistentLUFSCachePath = path.join(config.databaseFolderDir, "LUFSCache.json");

  if (process.env.NODE_ENV === 'production' || config.production) {
    config.auth = true;
    config.production = true;
  }
};

// Migrate config
export const updateConfig = (writeConfigToFile: boolean = !process.env.FREEZE_CONFIG_FILE): void => {
  let cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  let countChanged = 0;
  for (let key in defaultConfig) {
    if (!cfg.hasOwnProperty(key)) {
      console.log('写入设置', key);
      cfg[key] = (defaultConfig as any)[key];
      countChanged += 1;
    }
  }

  if (compareVersions.compare(cfg.version, versionDbRelativePath, '<')) {
    console.log('数据库位置已设置为程序目录下的sqlite文件夹');
    console.log('如需指定其它位置，请阅读0.6.0-rc.0更新说明');
  }

  if (countChanged || cfg.version !== pjson.version) {
    cfg.version = pjson.version;
    setConfig(cfg, writeConfigToFile)
  }
}

class publicConfig {
  get rewindSeekTime(): number {
    return config.rewindSeekTime;
  }
  get forwardSeekTime(): number {
    return config.forwardSeekTime;
  }
  export() {
    return {
      rewindSeekTime: this.rewindSeekTime,
      forwardSeekTime: this.forwardSeekTime,
    }
  }
}

export const sharedConfigHandle = new publicConfig();

// This part runs when the module is initialized
// TODO: refactor global side effect
if (!fs.existsSync(configPath)) {
  if (!fs.existsSync(configFolderDir)) {
    try {
      fs.mkdirSync(configFolderDir, { recursive: true });
    } catch(err: any) {
      console.error(` ! 在创建存放配置文件的文件夹时出错: ${err.message}`);
    }
  }
  const writeConfigToFile = !process.env.FREEZE_CONFIG_FILE;
  initConfig(writeConfigToFile);
} else {
  readConfig();
}
