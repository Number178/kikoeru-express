import fs from 'fs';
import path from 'path';
import { config } from '../config';
import { AILyricTaskStatus } from '../common';
import { idNumberToCode, codeToIdNumber, idSplitter, ID_TYPE_LIST, getMinCustomNumber, getMaxCustomNumber, isValidWorkId } from '../filesystem/idConverter';
import { dlsite_tag_uncensored_lut } from '../scraper/dlsite_tag_uncensored_lut';
import { dbSpecifiedFunctionName } from './knexfile';
import { rebuildStaticMetadataView } from './views';
import { nameToUUID } from '../scraper/utils';
import { knexConnections } from './knexfile';
import mysql from 'mysql2';
import knexMaker, { Knex } from 'knex';

// ===== 类型定义 =====

/** 作品元数据（insert / update 共用） */
interface WorkMeta {
  [key: string]: unknown;
  id: number;
  rootFolderName?: string;
  dir?: string;
  title: string;
  circle: { id: number; name: string };
  nsfw: boolean;
  release: string;
  dl_count: number;
  price: number;
  review_count: number;
  rate_count: number;
  rate_average_2dp: number;
  rate_count_detail: unknown;
  rank: unknown;
  lyric_status: string;
  original_work_id: number | null;
  tags: Array<{ id: number; name: string }>;
  vas: Array<{ id: string; name: string }>;
  // optional fields for update
  is_custom_meta?: number;
}

/** 自定义作品/部分元数据 */
interface PartialWorkMeta {
  title?: string;
  tags?: Array<{ id: number; name: string }>;
  vas?: Array<{ id: string; name: string }>;
  circle?: { id: number; name: string };
  release?: string;
  nsfw?: boolean;
  dl_count?: number | string;
  price?: number;
  review_count?: number;
  rate_count?: number;
  rate_average_2dp?: number;
  rate_count_detail?: unknown;
  rank?: unknown;
  original_work_id?: number;
  id?: number;
}

/** 高级搜索条件 */
export interface SearchCondition {
  t: number;
  d: string;
}

/** 用户对象 */
interface UserRecord {
  name: string;
  group?: string;
  password?: string;
}

/** knex 事务提供者 */
type TrxProvider = () => Promise<Knex.Transaction>;

/** knex query 泛型 */
type KnexQuery = ReturnType<typeof knex>;

// ====================

// knex 操作数据库
const environment = process.env.KNEX_ENV || process.env.NODE_ENV || 'development';
const knex = knexMaker(knexConnections[environment]);

function mysqlCheckTableExists(connection: mysql.Connection, tableName: string) {
  return new Promise<boolean>((resolve, reject) => {
    const query = `show tables like ?`;
    connection.query(query, [tableName], (err, results: mysql.QueryResult) => {
      if (err) {
        console.error('Error executing query:', err);
        reject(err);
        return;
      }

      if ((results as unknown[]).length > 0) {
        console.log(`Table "${tableName}" exists.`);
        resolve(true);
      } else {
        console.log(`Table "${tableName}" does not exist.`);
        resolve(false);
      }
    });
  });
}

async function checkDatabaseExists() {
  console.log('checkDatabaseExists: ', config.sqliteType);
  if (config.sqliteType.includes("sqlite3")) {
    const sqlitePath = path.join(config.databaseFolderDir, 'db.sqlite3');
    const exists = fs.existsSync(sqlitePath);
    console.log('checkDatabaseExists sqlite file path: : ', sqlitePath, ' exists: ', exists);
    return exists;
  } else if (config.sqliteType.includes("mysql")) {
    const connection = mysql.createConnection(config.mysqlConnection);
    const tableName = 't_translate_task'; // t_translate_task作为最后一个数据库被创建，用来检查数据库是否存在
    const exists = await mysqlCheckTableExists(connection, tableName);
    // 关闭数据库连接
    connection.end();
    return exists;
  }
}

// 各类数据库修复
async function fixDatabase(){
  // 修复自定义社团功能初期，导致circle_id可能为0，且存在两个同名circle的bug
  try {
    const zeroIdCircle = await knex('t_circle').where('id', 0).first();
    if (zeroIdCircle) {
      // 检查是否有同名circle
      const sameNameCircle = await knex('t_circle').where('name', zeroIdCircle.name).andWhereNot('id', zeroIdCircle.id).first();
      if (sameNameCircle) {
        await knex('t_work').where('circle_id', 0).update({ circle_id: sameNameCircle.id });
        await knex('t_circle').where('id', 0).del();
      }
      console.log(`修复circle id 0 bug`);
    }
  } catch (error) {
    console.error('修复数据库失败', error);
  }

  // 旧库 t_review.work_id 是 varchar：修复 number 绑定产生的 "1144225.0" 重复行。
  try {
    await repairReviewWorkIds();
  } catch (error) {
    console.error('修复 t_review.work_id 失败', error);
  }

  // D4：确保 staticMetadata 视图带 total_duration（t_track.duration 汇总）。
  // 老库没有新增 migration，靠这里每次启动幂等补齐；建库路径由 schema.ts 直接包含。
  try {
    await knex.select('total_duration').from('staticMetadata').limit(1);
  } catch {
    try {
      await rebuildStaticMetadataView(knex);
      console.log('已重建 staticMetadata 视图（补充 total_duration）');
    } catch (err) {
      console.error('重建 staticMetadata 视图失败', err);
    }
  }
}

/**
 * Takes a work metadata object and inserts it into the database.
 * @param {Object} work Work object.
 */
// Using trx as a query builder:
const insertWorkMetadata = (work: WorkMeta) => knex.transaction(trx => trx.raw(
  trx('t_circle')
    .insert({
      id: work.circle.id,
      name: work.circle.name,
    }).toString().replace('insert', dbSpecifiedFunctionName.insertOrIgnore),
)
  .then(() => trx('t_work')
    .insert({
      id: work.id,
      root_folder: work.rootFolderName,
      dir: work.dir,
      title: work.title,
      circle_id: work.circle.id,
      nsfw: work.nsfw,
      release: work.release,

      dl_count: work.dl_count,
      price: work.price,
      review_count: work.review_count,
      rate_count: work.rate_count,
      rate_average_2dp: work.rate_average_2dp,
      rate_count_detail: JSON.stringify(work.rate_count_detail),
      rank: work.rank ? JSON.stringify(work.rank) : null,
      lyric_status: work.lyric_status,
      original_work_id: work.original_work_id,
    }))
  .then(() => {
    // Now that work is in the database, insert relationships
    const promises = [];

    for (let i = 0; i < work.tags.length; i += 1) {
      promises.push(trx.raw(
        trx('t_tag')
          .insert({
            id: work.tags[i].id,
            name: work.tags[i].name,
          }).toString().replace('insert', dbSpecifiedFunctionName.insertOrIgnore),
      )
        .then(() => trx('r_tag_work')
          .insert({
            tag_id: work.tags[i].id,
            work_id: work.id,
          })));
    }

    for (let i = 0; i < work.vas.length; i += 1) {
      promises.push(trx.raw(
        trx('t_va')
          .insert({
            id: work.vas[i].id,
            name: work.vas[i].name,
          }).toString().replace('insert', dbSpecifiedFunctionName.insertOrIgnore),
      )
        .then(() => trx.raw(
          trx('r_va_work')
            .insert({
              va_id: work.vas[i].id,
              work_id: work.id,
            }).toString().replace('insert', dbSpecifiedFunctionName.insertOrIgnore))));
    }

    return Promise.all(promises)
      .then(() => trx);
  }));

/**
 * 更新音声的动态元数据
 * @param {Object} work Work object.
 */
const updateWorkMetadata = (work: WorkMeta, options: { includeVA?: boolean, includeTags?: boolean, purgeTags?: boolean, refreshAll?: boolean, includeNSFW?: boolean } = {}) => knex.transaction(async (trx) => {
  await trx('t_work')
    .where('id', '=', work.id)
    .update({
      dl_count: work.dl_count,
      price: work.price,
      review_count: work.review_count,
      rate_count: work.rate_count,
      rate_average_2dp: work.rate_average_2dp,
      rate_count_detail: JSON.stringify(work.rate_count_detail),
      rank: work.rank ? JSON.stringify(work.rank) : null,
      original_work_id: work.original_work_id,
    });

  if (options.includeVA || options.refreshAll) {
    await trx('r_va_work').where('work_id', work.id).del();
    for (const va of work.vas) {
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_va(id, name) VALUES (?, ?)`, [va.id, va.name]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO r_va_work(va_id, work_id) VALUES (?, ?)`, [va.id, work.id]);
    }
  }
  if (options.includeTags || options.refreshAll) {
    if (options.purgeTags) {
      await trx('r_tag_work').where('work_id', work.id).del();
    }
    for (const tag of work.tags) {
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_tag(id, name) VALUES (?, ?)`, [tag.id, tag.name]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO r_tag_work(tag_id, work_id) VALUES (?, ?)`, [tag.id, work.id]);
    }
  }

  // Fix a bug caused by DLsite changes
  if (options.includeNSFW) {
    await trx('t_work')
    .where('id', '=', work.id)
    .update({
      nsfw: work.nsfw
    });
  }

  if (options.refreshAll) {
    await trx.raw(
      trx('t_circle')
        .insert({
          id: work.circle.id,
          name: work.circle.name,
        })
        .toString()
        .replace('insert', dbSpecifiedFunctionName.insertOrIgnore)
    );
    
    await trx('t_work')
    .where('id', '=', work.id)
    .update({
      nsfw: work.nsfw,
      title: work.title,
      release: work.release,
      circle_id: work.circle.id,
    });
  }
});

const customWorkMetadata = (workId: number, someMetadata: PartialWorkMeta) => knex.transaction(async (trx) => {
  const workUpdate: Record<string, unknown> = {};
  let hasEdit = false;

  // ===== static / dynamic 标量字段 =====
  if (typeof someMetadata.title === 'string' && someMetadata.title.trim()) {
    workUpdate.title = someMetadata.title;
    hasEdit = true;
  }
  if (typeof someMetadata.release === 'string') {
    workUpdate.release = someMetadata.release;
    hasEdit = true;
  }
  if (typeof someMetadata.nsfw === 'boolean') {
    workUpdate.nsfw = someMetadata.nsfw;
    hasEdit = true;
  }
  for (const field of ['dl_count', 'price', 'review_count', 'rate_count', 'rate_average_2dp'] as const) {
    const value = someMetadata[field];
    if (value === undefined || value === null || value === '') continue;
    const num = Number(value);
    if (!Number.isFinite(num)) {
      throw new Error(`${field} 不是有效数字`);
    }
    workUpdate[field] = num;
    hasEdit = true;
  }
  if (someMetadata.rate_count_detail !== undefined) {
    workUpdate.rate_count_detail = JSON.stringify(someMetadata.rate_count_detail);
    hasEdit = true;
  }
  if (someMetadata.rank !== undefined) {
    workUpdate.rank = someMetadata.rank === null ? null : JSON.stringify(someMetadata.rank);
    hasEdit = true;
  }
  if (typeof someMetadata.original_work_id === 'number' && Number.isFinite(someMetadata.original_work_id)) {
    workUpdate.original_work_id = someMetadata.original_work_id;
    hasEdit = true;
  }

  // ===== 标签 =====
  if (someMetadata.tags) {
    hasEdit = true;
    // 先删除原有标签关系
    await trx('r_tag_work').where('work_id', workId).del();

    // 重新添加标签关系
    for (const tag of someMetadata.tags) {
      // id == 0，表示这个是新增的自定义tag，保证自定义的id为负数，和dlsite的正数id区分开来
      if (tag.id === 0) {
        const result = await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_tag(id, name) VALUES (
          CASE 
            WHEN (SELECT MIN(id) FROM t_tag) IS NULL THEN -1  -- 如果表为空，插入 -1
            WHEN (SELECT MIN(id) FROM t_tag) > 0 THEN -1  -- 如果最小值大于0，插入 -1
            ELSE (SELECT MIN(id) FROM t_tag) - 1  -- 否则插入最小值减一
          END,
          ?
        )
        RETURNING id; -- knex可能版本太老没有returning()能用，只能在sql里手动return了
        `, [tag.name]);
        tag.id = result[0] && result[0].id; // 使用刚刚新增的id
      } else {
        // 其他已有tag则直接尝试添加
        await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_tag(id, name) VALUES (?, ?)`, [tag.id, tag.name]);
      }
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO r_tag_work(tag_id, work_id) VALUES (?, ?)`, [tag.id, workId]);
    }
  }

  // ===== 声优 =====
  if (someMetadata.vas) {
    hasEdit = true;
    await trx('r_va_work').where('work_id', workId).del();
    for (const va of someMetadata.vas) {
      if (Number(va.id) === 0) va.id = nameToUUID(va.name); // 新增的声优需要强制设置一遍id
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_va(id, name) VALUES (?, ?)`, [va.id, va.name]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO r_va_work(va_id, work_id) VALUES (?, ?)`, [va.id, workId]);
    } 
  }

  // ===== 社团 =====
  if (someMetadata.circle) {
    hasEdit = true;
    const circle = someMetadata.circle;
    if (!circle.name) {
      throw new Error('社团名称不能为空');
    }

    // id == 0，表示这个是新增的自定义社团，保证自定义的id为负数，和dlsite的正数id区分开来
    if (circle.id === 0) {
      const result = await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_circle(id, name) VALUES (
        CASE 
          WHEN (SELECT MIN(id) FROM t_circle) IS NULL THEN -1  -- 如果表为空，插入 -1
          WHEN (SELECT MIN(id) FROM t_circle) > 0 THEN -1  -- 如果最小值大于0，插入 -1
          ELSE (SELECT MIN(id) FROM t_circle) - 1  -- 否则插入最小值减一
        END,
        ?
      )
      RETURNING id; -- knex可能版本太老没有returning()能用，只能在sql里手动return了
      `, [circle.name]);
      circle.id = result[0] && result[0].id; // 使用刚刚新增的id
      console.log("insert new circle: ", circle);
    } else {
      // 其他已有circle则直接尝试添加
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_circle(id, name) VALUES (?, ?)`, [circle.id, circle.name]);
      console.log("exists circle: ", circle);
    }
    workUpdate.circle_id = circle.id;
  }

  // 任何手动编辑都标记为自定义元数据，避免后续自动刷新覆盖用户改动
  if (hasEdit) {
    workUpdate.is_custom_meta = 1;
  }
  if (Object.keys(workUpdate).length > 0) {
    await trx('t_work').where('id', '=', workId).update(workUpdate);
  }
});

// 为新的自定义社团，分配社团id和作品id
const fillNewCustomMetaInfo = (someMetadata: PartialWorkMeta) => knex.transaction(async (trx) => {
  // 插入默认自定义社团
  // 检查默认自定义社团是否存在
  const existingRow = await trx('t_circle').where("name", "=", someMetadata.circle.name).first();
  if (existingRow) {
    someMetadata.circle.id = existingRow.id;
    console.log("existing row");
  } else {
    // 插入新社团
    let minId: number;
    const minIdRow = await trx('t_circle').min('id as minId').first();
    console.log("new minIdRow = ", minIdRow);
    if (!minIdRow) {
      minId = -1;
      console.log("no circle");
    } else if (minIdRow && minIdRow.minId > 0) {
      minId = -1;
      console.log("no custom circle");
    } else {
      minId = minIdRow.minId - 1;
      console.log("next custom circle");
    }
    console.log("insert new circle ", minId, someMetadata.circle.name);
    someMetadata.circle.id = minId;
    await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_circle(id, name) VALUES (?,?)`, [minId, someMetadata.circle.name] );
  }

  if (!isValidWorkId(someMetadata.id)) {
    // 分配新作品id
    const result = await trx('t_work')
      .whereBetween('id', [getMinCustomNumber(), getMaxCustomNumber()])
      .orderBy('id', 'desc')
      .first();
    let newWorkId: number;
    if (result) {
      newWorkId = result.id + 1;
    } else {
      newWorkId = getMinCustomNumber();
    }
    someMetadata.id = newWorkId;
  }
});

const updateWorkLyricStatus = (workId: number, new_status: string) => knex.transaction(async (trx) => {
  await trx('t_work')
    .where('id', '=', workId)
    .update({
      lyric_status: new_status,
    });
});

/**
 * `t_work.lyric_status` 的标签位。
 * 用下划线连接，例如 `ai_local_writeback`；顺序固定为 ai → local → writeback。
 */
const LYRIC_STATUS_FLAGS = ['ai', 'local', 'writeback'] as const;
type LyricStatusFlag = typeof LYRIC_STATUS_FLAGS[number];

function parseLyricStatus(status: string): Set<LyricStatusFlag> {
  const flags = new Set<LyricStatusFlag>();
  for (const token of String(status || '').split('_')) {
    if ((LYRIC_STATUS_FLAGS as readonly string[]).includes(token)) {
      flags.add(token as LyricStatusFlag);
    }
  }
  return flags;
}

function composeLyricStatus(flags: Set<LyricStatusFlag>): string {
  return LYRIC_STATUS_FLAGS.filter((flag) => flags.has(flag)).join('_');
}

function setLyricStatusFlag(flags: Set<LyricStatusFlag>, flag: LyricStatusFlag, present: boolean) {
  if (present) flags.add(flag);
  else flags.delete(flag);
}

/** 更新单个标签位，保留其它标签（例如写回不会清掉 ai / local） */
async function updateWorkLyricFlag(
  flag: LyricStatusFlag,
  present: boolean,
  currentStatus: string,
  workId: number,
) {
  const flags = parseLyricStatus(currentStatus);
  setLyricStatusFlag(flags, flag, present);
  const toStatus = composeLyricStatus(flags);
  if (toStatus !== currentStatus) {
    console.log(`update ${flag} lyric status: `, workId, toStatus);
    await updateWorkLyricStatus(workId, toStatus);
    return true;
  }
  return false;
}

async function updateWorkLocalLyricStatus(isContainLocalLyric: boolean, currentStatus: string, workId: number) {
  return updateWorkLyricFlag('local', isContainLocalLyric, currentStatus, workId);
}

async function updateWorkAILyricStatus(isContainAILyric: boolean, currentStatus: string, workId: number) {
  return updateWorkLyricFlag('ai', isContainAILyric, currentStatus, workId);
}

async function updateWorkWritebackLyricStatus(isContainWritebackLyric: boolean, currentStatus: string, workId: number) {
  return updateWorkLyricFlag('writeback', isContainWritebackLyric, currentStatus, workId);
}

/**
 * 扫描后一次性更新由文件系统推导的标签位（本地字幕 + 回传歌词）。
 * 在事务里读最新状态，避免先后调用两个函数时用旧值互相覆盖。
 */
async function updateWorkScanLyricStatus(
  workId: number,
  isContainLocalLyric: boolean,
  isContainWritebackLyric: boolean,
) {
  return knex.transaction(async (trx) => {
    const row = await trx('t_work')
      .select('lyric_status')
      .where('id', '=', workId)
      .first();
    if (!row) return false;

    const currentStatus = String(row.lyric_status || '');
    const flags = parseLyricStatus(currentStatus);
    setLyricStatusFlag(flags, 'local', isContainLocalLyric);
    setLyricStatusFlag(flags, 'writeback', isContainWritebackLyric);
    const toStatus = composeLyricStatus(flags);
    if (toStatus === currentStatus) return false;

    console.log('update scan lyric status: ', workId, toStatus);
    await trx('t_work').where('id', '=', workId).update({ lyric_status: toStatus });
    return true;
  });
}

/**
 * Fetches metadata for a specific work id.
 * @param {Number} id Work identifier.
 * @param {String} username 'admin' or other usernames for current user
 */
const getWorkMetadata = async (id: number, username: string) => {
  // TODO: do this all in a single transaction?
  // <= Yes, WTF is this
  // I think we are done.

    const ratingSubQuery = knex('t_review')
    .select(['t_review.work_id', 't_review.rating AS userRating', 't_review.review_text', 't_review.progress', "t_review.updated_at", 't_review.user_name'])
    .join('t_work', 't_work.id', 't_review.work_id')
    .where('t_review.user_name', username).as('userrate');

    const histroyQuery = knex('t_play_histroy')
      .select([
        't_play_histroy.work_id',
        't_play_histroy.state AS state',
        't_play_histroy.updated_at AS play_updated_at'
      ])
      .join('t_work', 't_work.id', 't_play_histroy.work_id')
      .where('t_play_histroy.user_name', "=", username).as('histroy');

    let query = () => knex('staticMetadata')
      .select(['staticMetadata.*', 'userrate.userRating', 'userrate.review_text', 'userrate.progress', 'userrate.updated_at', 'userrate.user_name', 'histroy.state', 'histroy.play_updated_at'])
      .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id')
      .leftJoin(histroyQuery, 'histroy.work_id', 'staticMetadata.id')
      .where('id', '=', id);

    const work = await query();
    if (work.length === 0) throw new Error(`There is no work with id ${id} in the database.`);
    return work;
};

/**
 * Tests if the given circle, tags and VAs are orphans and if so, removes them.
 * @param {*} trx Knex transaction object.
 * @param {*} circle Circle id to check.
 * @param {*} tags Array of tag ids to check.
 * @param {*} vas Array of VA ids to check.
 */
const cleanupOrphans = async (trxProvider: TrxProvider, circle: number, tags: number[], vas: string[])  => {
  const trx = await trxProvider();
  const getCount = (tableName: string, colName: string, colValue: unknown) => new Promise<number>((resolveCount, rejectCount) => {
    trx(tableName)
      .select(colName)
      .where(colName, '=', colValue)
      .count()
      .first()
      .then((res: Record<string, unknown>) => res['count(*)'])
      .then((count: number) => resolveCount(count))
      .catch((err: Error) => rejectCount(err));
  });

  const promises = [];
  promises.push(new Promise<void>((resolveCircle, rejectCircle) => {
    getCount('t_work', 'circle_id', circle)
      .then((count) => {
        if (count === 0) {
          trx('t_circle')
            .del()
            .where('id', '=', circle)
            .then(() => resolveCircle())
            .catch((err: Error) => rejectCircle(err));
        } else {
          resolveCircle();
        }
      });
  }));

  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i];
    const count = await getCount('r_tag_work', 'tag_id', tag);

    if (count === 0) {
      promises.push(
        trx('t_tag')
          .delete()
          .where('id', '=', tag),
      );
    }
  }

  for (let i = 0; i < vas.length; i += 1) {
    const va = vas[i];
    const count = await getCount('r_va_work', 'va_id', va);

    if (count === 0) {
      promises.push(
        trx('t_va')
          .delete()
          .where('id', '=', va),
      );
    }
  }

  await Promise.all(promises);
};

/**
 * Delete work related lyrics and the lyric files if exists
 */
const deleteWorkTranslateTasks = async (work_id: number, trxProvider: TrxProvider) => {
  const trx = await trxProvider();
  const tasks = await trx('t_translate_task').select('id').where('work_id', '=', work_id);

  for (const t of tasks) {
    const lyric_path = path.join(config.lyricFolderDir, `${t.id}.lrc`);
    if (fs.existsSync(lyric_path)) {
      fs.unlinkSync(lyric_path);
    }
  }

  await await trx('t_translate_task').del().where('work_id', '=', work_id);
};

/**
 * Removes a work and then its orphaned circles, tags & VAs from the database.
 * @param {Integer} id Work id.
 */
const removeWork = async (id: number, trxProvider: TrxProvider) => {
  const trx = await trxProvider();
  // Save circle, tags and VAs to array for later testing
    const circle = await trx('t_work').select('circle_id').where('id', '=', id).first();
    const tags = await trx('r_tag_work').select('tag_id').where('work_id', '=', id);
    const vas = await trx('r_va_work').select('va_id').where('work_id', '=', id);

    // clear translate task for this work if exists
    await deleteWorkTranslateTasks(id, trxProvider);

    await trx('t_play_histroy').del().where('work_id', '=', id);
    await trx('r_tag_work').del().where('work_id', '=', id);
    await trx('r_va_work').del().where('work_id', '=', id);
    await trx('t_review').del().where('work_id', '=', id);
    await trx('t_work').del().where('id', '=', id);
    await cleanupOrphans(
      trxProvider,
      circle.circle_id,
      tags.map((tag: { tag_id: number }) => tag.tag_id),
      vas.map((va: { va_id: string }) => va.va_id),
    );
};

/**
 * @param {Number} nsfw 0所有年龄分级，1仅全年龄，2仅十八禁
 */
function nsfwFilter(nsfw: number, knexQuery: KnexQuery) {
  switch(nsfw) {
    case 1: return knexQuery.where('nsfw', '=', false); // 全年龄
    case 2: return knexQuery.where('nsfw', '=', true); // 仅R18
    default: return knexQuery; // 无年龄限制
  }
}

/**
 * @param {String} lyricFilter
 * lyricFilter should be string of options, like "ai_local", "local", "local_no", "ai_local_writeback_no"
 * condition is OR
 */
function lyricFilter(lyricFilter: string, knexQuery: KnexQuery) {

  const raw = lyricFilter
    .trim()
    .split("_")
    .filter((x: string) => x.length > 0)
    .filter((x: string) => ["local", "ai", "writeback", "no"].includes(x))
    .map((x: string) => x === "no"
      ? `lyric_status = ''`
      : `lyric_status LIKE '%${x}%'`)
    .join(" OR ");

  let query = knexQuery;
  if (raw.length > 0) {
    query = knexQuery.whereRaw(`(${raw})`); // group in ()
  }
  return query;
}

/**
 * Returns list of works by circle, tag or VA.
 * @param {Number} id Which id to filter by.
 * @param {String} field Which field to filter by.
 */
const getWorksBy = (username: string, field?: "circle" | "tag" | "va", id?: string) => {
  let workIdQuery;
  const ratingSubQuery = knex('t_review')
    .select(['t_review.work_id', 't_review.rating'])
    .join('t_work', 't_work.id', 't_review.work_id')
    .where('t_review.user_name', username).as('userrate');

  switch (field) {
    case 'circle':
      return knex('staticMetadata').select(['staticMetadata.*', 'userrate.rating AS userRating'])
        .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id')
        .where('circle_id', '=', id);

    case 'tag':
      workIdQuery = knex('r_tag_work').select('work_id').where('tag_id', '=', id);
      return knex('staticMetadata').select(['staticMetadata.*', 'userrate.rating AS userRating'])
        .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id')
        .where('id', 'in', workIdQuery);

    case 'va':
      workIdQuery = knex('r_va_work').select('work_id').where('va_id', '=', id);
      return knex('staticMetadata').select(['staticMetadata.*', 'userrate.rating AS userRating'])
        .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id')
        .where('id', 'in', workIdQuery);

    default:
      return knex('staticMetadata').select(['staticMetadata.*', 'userrate.rating AS userRating'])
        .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id');
  }
};


export const AdvanceSearchCondType = {
  UNKNOWN: 0,
  FUZZY: 1, // 全文模糊搜索，包括标题，
  VA: 2,
  TAG: 3,
  CIRCLE: 4,
  CODE: 5,
};

/** 高级搜索 fuzzy 条件：整串只包含 6–8 位数字，或 RJ/BJ/VJ/CC + 6–8 位数字时，自动按番号搜索 */
const FUZZY_CODE_PATTERN = /^(RJ|BJ|VJ|CC)\d{6,8}$/i;
const FUZZY_NUMBER_PATTERN = /^\d{6,8}$/;

export function isCodeLikeFuzzySearch(value: string): boolean {
  const text = String(value || '').trim();
  return FUZZY_CODE_PATTERN.test(text) || FUZZY_NUMBER_PATTERN.test(text);
}

/** 构建番号/纯数字的 work 查询；无法识别时返回 null */
function buildCodeWorkIdQuery(searchCode: string) {
  const code = String(searchCode || '').trim();
  let workIdQuery = knex('t_work').select('id as work_id');
  if (/^(RJ|BJ|VJ|CC)\d+/i.test(code)) {
    return workIdQuery.where('id', '=', codeToIdNumber(code));
  }
  if (/^\d+/.test(code)) {
    const idNumber = parseInt(code);
    workIdQuery = workIdQuery.where('id', '=', idNumber);
    ID_TYPE_LIST.forEach((_, idTypeNumber) => {
      if (idTypeNumber === 0) return;
      workIdQuery = workIdQuery.orWhere('id', '=', idTypeNumber * idSplitter + idNumber);
    });
    return workIdQuery;
  }
  return null;
}

/**
 * 把旧版普通搜索的裸关键字转换成单条高级搜索条件。
 * 保留旧版行为：关键字任意位置出现 6–8 位数字时，按番号搜索；否则按 fuzzy 搜索。
 */
export function keywordToSearchConditions(keyword: string): SearchCondition[] {
  const text = String(keyword || '').trim();
  const legacyCodeMatch = /(RJ|BJ|VJ)?(\d{6,8})/i.exec(text);
  if (legacyCodeMatch) {
    return [{ t: AdvanceSearchCondType.CODE, d: legacyCodeMatch[0].toUpperCase() }];
  }
  return [{ t: AdvanceSearchCondType.FUZZY, d: text }];
}

// 高级搜索功能，支持多关键字聚合搜索；结果总是按 original_work_id 返回关联版本
function advanceSearch(
  conditions: SearchCondition[],
  username: string,
) {
  // 只有单个 fuzzy 条件才允许“数字/番号退化成 CODE”，用于兼容旧版普通搜索请求；
  // 多条件高级搜索中，fuzzy 条件应保持模糊匹配语义。
  const allowFuzzyCodeFallback = conditions.length === 1;
  const intersectQueryList = [];
  for (let cond of conditions) {
    const data = cond.d;
    if (cond.t === AdvanceSearchCondType.FUZZY) {
      const fuzzyText = String(data || '').trim();
      if (allowFuzzyCodeFallback && isCodeLikeFuzzySearch(fuzzyText)) {
        const codeWorkIdQuery = buildCodeWorkIdQuery(fuzzyText);
        if (codeWorkIdQuery) intersectQueryList.push(codeWorkIdQuery);
        continue;
      }

      // 全文模糊搜索
      // 构建模糊匹配，返回work_id query
      const circleIdQuery = knex('t_circle').select('id').where('name', 'like', `%${fuzzyText}%`);
      const tagIdQuery = knex('t_tag').select('id').where('name', 'like', `%${fuzzyText}%`);
      const vaIdQuery = knex('t_va').select('id').where('name', 'like', `%${fuzzyText}%`);

      const workIdQuery =
        knex('t_work').select('id as work_id') // 用work_id这个名字来统一所有搜索到的作品id
          .where('title', 'like', `%${fuzzyText}%`) // 作品标题名模糊匹配
          .orWhere('circle_id', 'in', circleIdQuery) // 社团名模糊匹配
          .union([
            knex('r_tag_work').select('work_id').where('tag_id', 'in', tagIdQuery), // 标签模糊匹配
            knex('r_va_work').select('work_id').where('va_id', 'in', vaIdQuery), // 声优模糊匹配
          ]);

      intersectQueryList.push(workIdQuery);
    } else if (cond.t === AdvanceSearchCondType.TAG) {
      // 标签id搜索
      const workIdQuery = knex('r_tag_work').select('work_id').where('tag_id', '=', data);
      intersectQueryList.push(workIdQuery);
    } else if (cond.t === AdvanceSearchCondType.VA) {
      // 声优id搜索
      const workIdQuery = knex('r_va_work').select('work_id').where('va_id', '=', data);
      intersectQueryList.push(workIdQuery);
    } else if (cond.t === AdvanceSearchCondType.CIRCLE) {
      // 社团id搜索
      const workIdQuery = knex('t_work').select('id as work_id').where('circle_id', '=', data);
      intersectQueryList.push(workIdQuery);
    } else if (cond.t === AdvanceSearchCondType.CODE) {
      // 番号搜索
      const workIdQuery = buildCodeWorkIdQuery(String(data || ''));
      if (workIdQuery) intersectQueryList.push(workIdQuery);
    }
  }

  const ratingSubQuery = knex('t_review')
    .select(['t_review.work_id', 't_review.rating'])
    .join('t_work', 't_work.id', 't_review.work_id')
    .where('t_review.user_name', username).as('userrate');

  // 最终返回的work数据源
  const query = knex('staticMetadata').select(['staticMetadata.*', 'userrate.rating AS userRating'])
    .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id');

  // 多个条件在 t_work.id 上取交集；没有条件时等价于全部作品
  const matchedWorkIds = intersectQueryList.reduce(
    (accQuery, idQuery) => accQuery.andWhere("id", "in", idQuery),
    knex('t_work').select('id'),
  );

  // 按 original_work_id 返回同一原始作品的所有版本
  const originalWorkIds = knex('t_work').select('original_work_id').where('id', 'in', matchedWorkIds);
  return query.where('original_work_id', 'in', originalWorkIds);
}

/**
 * 获取所有社团/标签/声优的元数据列表
 * @param {Starting} field ['circle', 'tag', 'va'] 中的一个
 */
const getLabels = (field: string) => {
  if (field === 'circle') {
    return knex('t_work')
      .join(`t_${field}`, `${field}_id`, '=', `t_${field}.id`)
      .select(`t_${field}.id`, 'name')
      .groupBy(`${field}_id`)
      .count(`${field}_id as count`);
  } else if (field === 'tag' || field === 'va') {
    return knex(`r_${field}_work`)
      .join(`t_${field}`, `${field}_id`, '=', 'id')
      .select('id', 'name')
      .groupBy(`${field}_id`)
      .count(`${field}_id as count`);
  }
};

/**
 * 创建一个新用户
 * @param {Object} user User object.
 */
const createUser = (user: UserRecord) => knex.transaction(trx => trx('t_user')
  .where('name', '=', user.name)
  .first()
  .then((res) => {
    if (res) {
      throw new Error(`用户 ${user.name} 已存在.`);
    }
    return trx('t_user')
      .insert(user);
  }));

/**
 * 更新用户密码
 * @param {Object} user User object.
 * @param {String} newPassword new password
 */
const updateUserPassword = (user: UserRecord, newPassword: string) => knex.transaction(trx => trx('t_user')
  .where('name', '=', user.name)
  .first()
  .then((res) => {
    if (!res) {
      throw new Error('用户名或密码错误.');
    }
    return trx('t_user')
      .where('name', '=', user.name)
      .update({
        password: newPassword
      });
  }));

/**
 * 重置用户密码为 "password"
 * @param {Object} user User object.
 */
const resetUserPassword = (user: UserRecord) => knex.transaction(trx => trx('t_user')
  .where('name', '=', user.name)
  .first()
  .then((res) => {
    if (!res) {
      throw new Error('用户名错误.');
    }
    return trx('t_user')
      .where('name', '=', user.name)
      .update({
        password: 'password'
      });
  }));

/**
 * 删除用户
 * @param {Object} user User object.
 */
const deleteUser = (users: UserRecord[]) => knex.transaction(trx => trx('t_user')
  .where('name', 'in', users.map((user: UserRecord) => user.name))
  .del());


/**
 * 旧版本 t_review.work_id 是 varchar；把 JS number 绑定到 TEXT 列会存成 "1144225.0"。
 * 统一成不带小数的字符串，既能让 UPDATE 命中老行，也能兼容新库的 bigint 列。
 */
function canonicalReviewWorkId(workid: number | string): string {
  const numeric = Number(workid);
  return Number.isFinite(numeric) ? String(Math.trunc(numeric)) : String(workid);
}

function timestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (value === null || value === undefined) return 0;
  const text = String(value);
  const parsed = new Date(text.includes('T') ? text : text.replace(' ', 'T') + 'Z');
  return isNaN(parsed.getTime()) ? 0 : parsed.getTime();
}

/**
 * 修复旧库 t_review 的 "1144225.0" 重复行：合并到无小数的 canonical work_id。
 * 旧库的 work_id 是 varchar，number 绑定进来会存成带 .0 的文本，导致同一作品
 * 在新旧两个主键值下各有一行，进度筛选会同时命中。
 */
async function repairReviewWorkIds(): Promise<void> {
  let rows: Array<Record<string, unknown>>;
  try {
    rows = await knex('t_review')
      .select('user_name', 'work_id', 'rating', 'review_text', 'progress', 'created_at', 'updated_at')
      .whereRaw("work_id LIKE '%.0'");
  } catch (err) {
    console.error('检查 t_review.work_id 失败', err);
    return;
  }
  let fixed = 0;
  for (const row of rows) {
    const rawWorkId = String(row.work_id);
    const canonical = canonicalReviewWorkId(rawWorkId);
    if (canonical === rawWorkId) continue;
    try {
      const existing = await knex('t_review')
        .where({ user_name: row.user_name, work_id: canonical })
        .first();
      await knex.transaction(async (trx) => {
        if (!existing) {
          await trx('t_review')
            .where({ user_name: row.user_name, work_id: rawWorkId })
            .update({ work_id: canonical });
          return;
        }
        const rowNewer = timestampMs(row.updated_at) >= timestampMs(existing.updated_at);
        const newer = rowNewer ? row : existing;
        const older = rowNewer ? existing : row;
        const merged = {
          user_name: row.user_name,
          work_id: canonical,
          rating: (newer.rating === null || newer.rating === undefined) ? older.rating : newer.rating,
          review_text: (newer.review_text === null || newer.review_text === undefined) ? older.review_text : newer.review_text,
          progress: (newer.progress === null || newer.progress === undefined) ? older.progress : newer.progress,
          created_at: older.created_at || newer.created_at,
          updated_at: newer.updated_at || older.updated_at,
        };
        await trx('t_review')
          .where({ user_name: row.user_name })
          .whereIn('work_id', [rawWorkId, canonical])
          .del();
        await trx('t_review').insert(merged);
      });
      fixed++;
    } catch (err) {
      console.error(`修复 t_review.work_id=${rawWorkId} 失败`, err);
    }
  }
  if (fixed > 0) console.log(`修复 t_review 旧版 work_id 重复行: ${fixed} 条`);
}

// 添加星标或评语或进度
const updateUserReview = async (username: string, workid: number | string, rating: number, review_text = '', progress = '', starOnly = true, progressOnly= false) => knex.transaction(async(trx) => {
    const workId = canonicalReviewWorkId(workid);
    //UPSERT
    if (starOnly) {
      await trx.raw('UPDATE t_review SET rating = ?, updated_at = CURRENT_TIMESTAMP WHERE user_name = ? AND work_id = ?;', [rating, username, workId]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_review (user_name, work_id, rating) VALUES (?, ?, ?);`, [username, workId, rating]);
    } else if (progressOnly) {
      await trx.raw('UPDATE t_review SET progress = ?, updated_at = CURRENT_TIMESTAMP WHERE user_name = ? AND work_id = ?;', [progress, username, workId]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_review (user_name, work_id, progress) VALUES (?, ?, ?);`, [username, workId, progress]);
    } else {
      await trx.raw('UPDATE t_review SET rating = ?, review_text = ?, progress = ?, updated_at = CURRENT_TIMESTAMP WHERE user_name = ? AND work_id = ?;', [rating, review_text, progress, username, workId]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_review (user_name, work_id, rating, review_text, progress) VALUES (?, ?, ?, ?, ?);`, [username, workId, rating, review_text, progress]);
    }
});

// 删除星标、评语及进度
const deleteUserReview = (username: string, workid: number | string) => knex.transaction(trx => trx('t_review')
  .where('user_name', '=', username)
  .andWhere('work_id', '=', canonicalReviewWorkId(workid))
  .del());

interface GetWorksWithReviewsParams {
  username?: string;
  limit?: number;
  offset?: number;
  orderBy?: string;
  sortOption?: string;
  filter?: string;
}
// 读取星标及评语 + 作品元数据
const getWorksWithReviews = async ({username = '', limit = 1000, offset = 0, orderBy = 'release', sortOption = 'desc', filter}: GetWorksWithReviewsParams = {}) => {
  let works: object[];
  let totalCount: number;

  const ratingSubQuery = knex('t_review')
  .select(['t_review.work_id', 't_review.rating AS userRating', 't_review.review_text', 't_review.progress', 't_review.updated_at as review_updated_at', 't_review.user_name'])
  .join('t_work', 't_work.id', 't_review.work_id')
  .where('t_review.user_name', username).as('userrate');

  // 进度列表也带上最近播放历史：前端可显示「已播放 / 队列总时长」。
  const histroySubQuery = knex('t_play_histroy')
    .select([
      't_play_histroy.work_id',
      't_play_histroy.state AS state',
      't_play_histroy.updated_at AS play_updated_at',
    ])
    .where('t_play_histroy.user_name', username).as('histroy');

  if (orderBy == "updated_at") {
    // 这里排序应该是按照review updated_at时间，注意t_work/staticMetadata中也有updated_at
    orderBy = "review_updated_at";
  }
  let query = () => knex('staticMetadata')
    .select([
      'staticMetadata.*',
      'userrate.userRating',
      'userrate.review_text',
      'userrate.progress',
      'review_updated_at',
      'userrate.user_name',
      'histroy.state',
      'histroy.play_updated_at',
    ])
    .join(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id')
    .leftJoin(histroySubQuery, 'histroy.work_id', 'staticMetadata.id')
    .orderBy(orderBy, sortOption).orderBy([{ column: 'release', order: 'desc'}, { column: 'id', order: 'desc' }]);

  if (filter) {
    totalCount = await countQuery(query().where('progress', '=', filter), 'id') as number;
    works = await query().where('progress', '=', filter).limit(limit).offset(offset);
  } else {
    totalCount = await countQuery(query(), 'id') as number;
    works = await query().limit(limit).offset(offset);
  }

  return {works, totalCount};
};

const getPlayHistroy = async ({username = '', sortOption = 'desc', limit = 1000, offset = 0}) => {
  let works: object[];
  let totalCount: number;
  const histroyQuery = knex('t_play_histroy')
    .select([
      't_play_histroy.work_id',
      't_play_histroy.state AS state',
      't_play_histroy.updated_at AS play_updated_at'
    ])
    .join('t_work', 't_work.id', 't_play_histroy.work_id')
    .where('t_play_histroy.user_name', "=", username).as('histroy');

  const query = () => knex('staticMetadata')
    .select(['staticMetadata.*', 'histroy.state', 'histroy.play_updated_at'])
    .join(histroyQuery, 'histroy.work_id', 'staticMetadata.id')
    .orderBy('play_updated_at', sortOption);

  totalCount = await countQuery(query(), 'id') as number;
  works = await query().limit(limit).offset(offset);

  return {works, totalCount};
};

const updatePlayHistroy = async (username: string, work_id: number, state: string) => knex.transaction(async(trx) => {
  await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_play_histroy (user_name, work_id, state) VALUES (?, ?, ?);`, [username, work_id, state]);
  await trx.raw('UPDATE t_play_histroy SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE user_name = ? AND work_id = ?;', [state, username, work_id]);
});

async function deletePlayHistroy(username: string, work_id: number) {
  await knex('t_play_histroy').select('*').where('work_id', '=', work_id).where('user_name', '=', username).first().del();
}

const getMetadata = ({field = 'circle', id}: {field?: "circle" | "tag" | "va", id?: string} = {}) => {
  const validFields = ['circle', 'tag', 'va'];
  if (!validFields.includes(field)) throw new Error('无效的查询域');
  return knex(`t_${field}`)
    .select('*')
    .where('id', '=', id)
    .first();
};

const createTranslateTask = async (work_id: number, audio_path: string) => {
  console.log('createTranslateTask', work_id, audio_path);
  
  let query = () => knex('t_translate_task')
    .select('id')
    .where('work_id', '=', work_id)
    .where('audio_path', '=', audio_path);

  const work = await query();
  const rjcode = idNumberToCode(work_id);
  if (work.length > 0) {
    throw new Error(`${rjcode} already contain translation task[${audio_path}] in the database.`);
  }
  console.log('no duplicate task, insert task now');

  return await knex.transaction((trx) => trx('t_translate_task').insert({
    work_id,
    audio_path,
    status: AILyricTaskStatus.PENDING,
    worker_name: "",
    worker_status: "",
    secret: "",
  }));
};

/**
 * Returns list of tasks for translate
 * @param {Number} work_id Which work id to filter by.
 * @param {String} file_name Which audio of this work
 * @param {Array} array of constants of AILyricTaskStatus
 */
const getTranslateTasks = (work_id: number, file_name: string | null, status_arr: number[]) => {
  let query = knex('t_translate_task')
    .select([
      't_translate_task.id',
      't_translate_task.work_id',
      't_translate_task.audio_path',
      't_translate_task.status',
      't_translate_task.worker_name',
      't_translate_task.worker_status',
      't_work.title',
    ])
    .leftJoin('t_work', 't_translate_task.work_id', 't_work.id');

  if (work_id > 0) {
    query = query.where('t_translate_task.work_id', '=', work_id);
  }

  if (file_name) {
    query = query.where('t_translate_task.audio_path', 'like', `%${file_name}%`);
  }

  if (status_arr.length > 0) {
    query = query.whereIn('t_translate_task.status', status_arr);
  }

  return query;
};

async function markWorkAILyricStatus(work_id: number, username: string, hasLyric: boolean) {
  const workList = await getWorkMetadata(work_id, username);
  const work = workList[0];

  await updateWorkAILyricStatus(hasLyric, work.lyric_status, work.id);
}

// memo 列可能为 NULL，这里本地做与 filesystem/utils.parseWorkMemo 等价的处理。
// 不能从 utils 导入：utils 现在会读取 t_track（经 database/trackStore）访问 db，会形成循环依赖。
function parseWorkMemoLocal(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

async function getWorkMemo(work_id: number) {
  const work = await knex('t_work')
    .select('id', 'memo')
    .where('id', '=', work_id)
    .first();

  return parseWorkMemoLocal(work.memo);
}

// memo 结构见 filesystem/utils.ts 的 WorkMemo（这里只用 object，避免 db 层反向依赖文件系统层）
async function setWorkMemo(work_id: number, memo: object) {
  await knex('t_work')
    .where('id', '=', work_id)
    .update({
      memo: JSON.stringify(memo)
    });
}

// 反和谐dlsite的标签
async function uncensorDlsiteTags() {
  const language = config.tagLanguage;
  for (let tagId in dlsite_tag_uncensored_lut) {
    const uncensorTagName = dlsite_tag_uncensored_lut[tagId as keyof typeof dlsite_tag_uncensored_lut][language as keyof typeof dlsite_tag_uncensored_lut[keyof typeof dlsite_tag_uncensored_lut]].name;
    if (!uncensorTagName) {
      console.warn(`uncensor tag id[${tagId}], get name failed: ${uncensorTagName}, skip it`);
      continue;
    }
    console.log(`reset tag[${tagId}] name to ${uncensorTagName}`);
    await knex('t_tag').where('id', '=', tagId).update({
      name: uncensorTagName,
    });
  }
}

// count rows
async function countQuery(query: KnexQuery, column: string) {
  return (await knex.from(query.as("temp")).count(column, {as: "count"}))[0].count;
}

export {
  knex, insertWorkMetadata, getWorkMetadata, removeWork, getWorksBy, updateWorkMetadata,
  updateWorkLyricStatus,
  updateWorkLocalLyricStatus, updateWorkAILyricStatus, updateWorkWritebackLyricStatus,
  updateWorkScanLyricStatus,
  getLabels, getMetadata,
  createUser, updateUserPassword, resetUserPassword, deleteUser,
  getWorksWithReviews, updateUserReview, deleteUserReview,
  getPlayHistroy, updatePlayHistroy, deletePlayHistroy,
  createTranslateTask, getTranslateTasks, markWorkAILyricStatus,
  nsfwFilter, lyricFilter,
  getWorkMemo, setWorkMemo,
  advanceSearch,
  uncensorDlsiteTags,
  checkDatabaseExists,
  countQuery,
  customWorkMetadata,
  fillNewCustomMetaInfo,
  fixDatabase
};