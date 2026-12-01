import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { cloneDeep } from "lodash";
import { getWritebackCapabilities } from './auth/kikoetaWriteback';

type NodeEnv = 'development' | 'production' | 'test';

const isUsePkg: boolean = Boolean(process.pkg);
const isFreezeConfigFile: boolean = Boolean(process.env.FREEZE_CONFIG_FILE);
const isDocker: boolean = Boolean(process.env.IS_DOCKER);
const nodeEnv: NodeEnv = (process.env.NODE_ENV as NodeEnv) || 'development';
export const configFolderDir: string = path.join(genDefaultDataPath(), 'config');
const configPath: string = path.join(configFolderDir, 'config.json');
import pjson from '../package.json';

// 默认情况下 cover/sqlite/config目录在哪个文件夹
// KIKOERU_DATA_DIR 可覆盖数据根：测试用它把 config/sqlite/covers 隔离到临时目录，
// 且 fork 出来的扫描子进程会继承该环境变量，从而与父进程共用同一套临时数据。
function genDefaultDataPath(): string {
  if (process.env.KIKOERU_DATA_DIR) return process.env.KIKOERU_DATA_DIR;
  return isUsePkg ? path.join(process.execPath, '..') : path.join(__dirname, '..', '..');
}

/** 凭据占位符：读取配置时替换，写回时据此回填真实值 */
export const CREDENTIAL_PLACEHOLDER = '******';

/** 本地媒体库：可读可写 */
export interface LocalRootFolder {
  name: string;                  // 别名，t_work.root_folder 引用它
  type?: 'local';                // 缺省 = 'local'（兼容旧 config.json）
  path: string;                  // 本机绝对路径
}

/** OpenList 远程媒体库：只读（唯一例外是 CC 自定义作品改名） */
export interface OpenListRootFolder {
  name: string;
  type: 'openlist';
  url: string;                   // 例如 http://192.168.1.2:5244
  basePath: string;              // 媒体库在 OpenList 中的文件路径
  username?: string;
  password?: string;             // 明文存储
  requestTimeoutMs?: number;     // 缺省 15000
  rawUrlCacheTtlMs?: number;     // 签名直链缓存时长，缺省 3600000（1 小时）
}

export type RootFolder = LocalRootFolder | OpenListRootFolder;

interface Config {
  version: string;
  production: boolean;
  dbBusyTimeout: number;
  checkUpdate: boolean;
  checkBetaUpdate: boolean;
  maxParallelism: number;
  workScanConcurrency: number;
  rootFolders: RootFolder[];
  excludeFolderGlobs: string[];
  coverFolderDir: string;
  databaseFolderDir: string;
  lyricFolderDir: string;
  /** @deprecated 转码已迁到 audio_cache/<番号>/transcode；仅为兼容旧 config.json 保留 */
  transcodeFolderDir: string;
  /** @deprecated 转码临时目录已迁到 audio_cache/<番号>/transcode/temp；仅为兼容旧 config.json 保留 */
  transcodeTempFolderDir: string;
  audioCacheFolderDir: string;
  /** @deprecated LUFS 已落 t_track.lufs；仅为兼容旧 config.json 保留 */
  persistentLUFSCachePath: string;
  coverUseDefaultPath: boolean;
  dbUseDefaultPath: boolean;
  voiceWorkDefaultPath: string;
  auth: boolean;
  /** Kikoeta 歌词回写：是否允许外部客户端把 AI 歌词写入音轨目录，默认关闭 */
  kikoetaWritebackEnabled: boolean;
  /** Kikoeta 歌词回写鉴权方式：仅站点账号，或账号 + 16 位密钥 */
  kikoetaWritebackAuth: 'account' | 'account_and_key';
  /** 回写密钥的 sha256（十六进制），不保存明文 */
  kikoetaWritebackKeyHash: string;
  md5secret: string;
  jwtsecret: string;
  expiresIn: number;
  scannerMaxRecursionDepth: number;
  enableFileWatcher: boolean;
  /** 文件监听的防抖延迟（毫秒），默认 10000；测试可调小 */
  fileWatcherDebounceMs: number;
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
  // 作品文件扫描队列：一次只处理一个作品，这里是单个作品内并行 ffprobe 的数量
  workScanConcurrency: 2,
  rootFolders: [],
  excludeFolderGlobs: [
    "**/@eaDir/**",
  ],
  coverFolderDir: './covers',
  databaseFolderDir: './sqlite',
  lyricFolderDir: './sqlite/lyrics', // lyric folder reuse databaseFolderDir relative path, for instance: ./sqlite/lyrics
  // transcodeFolderDir / transcodeTempFolderDir / persistentLUFSCachePath 已废弃，
  // 转码与波形/LUFS 统一到 audio_cache + t_track；保留字段仅为兼容旧 config.json
  transcodeFolderDir: "./sqlite/transcode",
  transcodeTempFolderDir: "./sqlite/transcode/temp",
  audioCacheFolderDir: "./sqlite/audio_cache", // 统一音频缓存根目录（waveform / transcode 等）
  persistentLUFSCachePath: "./sqlite/LUFSCache.json",
  coverUseDefaultPath: false, // Ignores coverFolderDir if set to true
  dbUseDefaultPath: true, // Ignores databaseFolderDir if set to true
  voiceWorkDefaultPath: voiceWorkDefaultPath(),
  auth: nodeEnv === 'production' ? true : false,
  kikoetaWritebackEnabled: false,
  kikoetaWritebackAuth: 'account',
  kikoetaWritebackKeyHash: '',
  md5secret: crypto.randomBytes(32).toString('hex'),
  jwtsecret: crypto.randomBytes(32).toString('hex'),
  expiresIn: 2592000,
  scannerMaxRecursionDepth: 2,
  enableFileWatcher: false,
  fileWatcherDebounceMs: 10 * 1000,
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
  console.log(`readOrMakeConfig called, configPath: ${configPath}, configFolderDir: ${configFolderDir}`);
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

  // 媒体库凭据回填：前端拿到的是脱敏占位符，保存时不能把真实密码覆盖成占位符
  if (Array.isArray(newConfigValues.rootFolders)) {
    newConfigValues.rootFolders = newConfigValues.rootFolders.map((rf) => {
      if (rf && rf.type === 'openlist' && rf.password === CREDENTIAL_PLACEHOLDER) {
        const existing = config.rootFolders.find((x) => x.name === rf.name);
        if (existing && existing.type === 'openlist' && existing.password) {
          return { ...rf, password: existing.password };
        }
      }
      return rf;
    }) as RootFolder[];
  }

  // Merge config
  Object.assign(config, newConfigValues);
  writeConfig(config);
}

// 实时处理某些配置参数
// 有些值需要特殊处理，例如相对路径需要被处理成绝对路径
// 导出以便单测覆盖各配置解析分支（行为不变）
export function fixSomeConfigParameter(inputConfig: Config): Config {
  const outputConfig = Object.assign({}, cloneDeep(defaultConfig), cloneDeep(inputConfig));

  // 已废弃的配置项：清理旧 config.json 中的残留，避免继续出现在管理后台
  // （清理已从扫描流程中独立出来，改为手动触发）
  delete (outputConfig as unknown as Record<string, unknown>).skipCleanup;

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
  outputConfig.audioCacheFolderDir = path.join(outputConfig.databaseFolderDir, "audio_cache");
  outputConfig.persistentLUFSCachePath = path.join(outputConfig.databaseFolderDir, "LUFSCache.json");

  // 媒体库：补齐 type 并校验，非法项跳过并告警（不让进程崩溃）
  outputConfig.rootFolders = (outputConfig.rootFolders || []).reduce((acc: RootFolder[], raw: RootFolder) => {
    const rf = raw as unknown as Record<string, unknown>;
    if (!rf || typeof rf !== 'object' || !rf.name) {
      console.warn(' rootFolders 中存在缺少 name 的项，已跳过:', rf);
      return acc;
    }

    const name = String(rf.name);
    const type = typeof rf.type === 'string' ? rf.type : 'local';
    if (type === 'local') {
      if (!rf.path) {
        console.warn(` rootFolder "${name}" 缺少 path，已跳过`);
        return acc;
      }
      acc.push({ ...(rf as object), type: 'local' } as LocalRootFolder);
      return acc;
    }

    if (type === 'openlist') {
      if (!rf.url || !rf.basePath) {
        console.warn(` rootFolder "${name}" 缺少 url 或 basePath，已跳过`);
        return acc;
      }
      acc.push({ ...(rf as object), type: 'openlist' } as OpenListRootFolder);
      return acc;
    }

    console.warn(` rootFolder "${name}" 的 type="${type}" 不受支持，已跳过`);
    return acc;
  }, []);

  console.log('Config: rootFolders =', outputConfig.rootFolders.map(rf => `${rf.name}(${rf.type || 'local'})`).join(', '));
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
    // 客户端（Kikoeta 等）用它判断能否把 AI 歌词回写到音轨目录
    kikoetaWriteback: getWritebackCapabilities(config, config.auth),
  };
}