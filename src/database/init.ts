import fs from 'fs';
import { md5 } from '../auth/utils';
import { knexMigrate } from './knex-migrate';
import { createUser, checkDatabaseExists, fixDatabase } from './db';
import pjson from '../../package.json';
import compareVersions from 'compare-versions';
import { config, migrateConfigVersion } from '../config';
import { applyFix } from '../upgrade';
import { createSchema } from './schema';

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

const initDatabase = async () => {
  let configVersion = config.version;
  let currentVersion = pjson.version;

  
  async function runMigrations () {
    await knexMigrate('up', undefined, ({ action, migration }) => {
      console.log('Doing ' + action + ' on ' + migration);
    });
  }

  async function skipMigrations () {
    await knexMigrate('skipAll', undefined);
  }

  // Fix a nasty bug introduced in v0.5.1
  async function fixMigrations () {
    if (compareVersions.compare(configVersion, 'v0.5.1', '>=') && compareVersions.compare(configVersion, 'v0.5.3', '<')) {
      await knexMigrate('skipAll', '20210108093032');
    }
  }

  function initDatabaseDir () {
    if (!ensureDir(config.databaseFolderDir)) {
      console.error(` ! 在创建存放数据库文件的文件夹时出错`);
    }
  }

  function ensureAudioCacheDir() {
    // 统一音频缓存根目录（audio_cache，将来 waveform / transcode 都放这里）
    if (!ensureDir(config.audioCacheFolderDir)) {
      console.error(` ! 在创建音频缓存文件夹时出错`);
    }
  }

  function ensureTranscodeDir() {
    // 创建转码文件夹
    if (!ensureDir(config.transcodeFolderDir)) {
      console.error(` ! 在创建存放转码文件的文件夹时出错`);
    }
    if (!ensureDir(config.transcodeTempFolderDir)) {
      console.error(` ! 在创建存放临时转码文件的文件夹时出错`);
    }
  }

  const databaseExist = await checkDatabaseExists();

  // 迁移或创建数据库结构
  if (databaseExist && compareVersions.compare(currentVersion, configVersion, '>')) {
    console.log('升级中');
    const oldVersion = config.version;
    try {
      await applyFix(oldVersion);
      await fixMigrations();
      await runMigrations();
      migrateConfigVersion();
    } catch (error) {
      console.log('升级迁移过程中出错，请在GitHub issues中报告作者');
      console.error(error);
    }
  } else if (!databaseExist) {
    initDatabaseDir();
    await createSchema();
    try { // 创建内置的管理员账号
      await createUser({
        name: 'admin',
        password: md5('admin'),
        group: 'administrator'
      });
    } catch(err) {{
        console.error(err.message);
        process.exit(1);
      }
    }
    try {
      await skipMigrations();
    } catch (err) {
      console.error(` ! 在构建数据库结构过程中出错: ${err.message}`, err.stack);
      process.exit(1);
    }
    if (compareVersions.compare(currentVersion, configVersion, '>')) {
      // Update config only. Do not apply fix to database.
      migrateConfigVersion();
    }
  }

  ensureAudioCacheDir();
  ensureTranscodeDir();
  await fixDatabase();
};

export { initDatabase };