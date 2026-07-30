import fs from 'fs';
import path from 'path';
import { config } from '../config';
import { AILyricTaskStatus } from '../common';
import { idNumberToCode, codeToIdNumber, idSplitter, ID_TYPE_LIST, getMinCustomNumber, getMaxCustomNumber, isValidWorkId } from '../filesystem/idConverter';
import { dlsite_tag_uncensored_lut } from '../scraper/dlsite_tag_uncensored_lut';
import { ensureIsJsonObject } from '../filesystem/utils';
import { dbSpecifiedFunctionName } from './knexfile';
import { nameToUUID } from '../scraper/utils';
import { knexConnections } from './knexfile';
import mysql from 'mysql2';
import knexMaker from 'knex';

// knex 操作数据库
const environment = process.env.KNEX_ENV || process.env.NODE_ENV || 'development';
const knex = knexMaker(knexConnections[environment]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mysqlCheckTableExists(connection: any, tableName: any) {
  return new Promise((resolve, reject) => {
    const query = `show tables like ?`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    connection.query(query, [tableName], (err: any, results: any) => {
      if (err) {
        console.error('Error executing query:', err);
        reject(err);
        return;
      }

      if (results.length > 0) {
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
}

/**
 * Takes a work metadata object and inserts it into the database.
 * @param {Object} work Work object.
 */
// Using trx as a query builder:
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const insertWorkMetadata = (work: any) => knex.transaction(trx => trx.raw(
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const updateWorkMetadata = (work: any, options: { includeVA?: boolean, includeTags?: boolean, purgeTags?: boolean, refreshAll?: boolean, includeNSFW?: boolean } = {}) => knex.transaction(async (trx) => {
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const customWorkMetadata = (workId: any, someMetadata: any) => knex.transaction(async (trx) => {
  // 修改标题
  if (someMetadata.title) {
    await trx('t_work').where('id', '=', workId).update({title: someMetadata.title});
  }

  // 修改标签
  if (someMetadata.tags) {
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

  // 修改声优
  if (someMetadata.vas) {
    await trx('r_va_work').where('work_id', workId).del();
    for (const va of someMetadata.vas) {
      if (va.id == 0) va.id = nameToUUID(va.name); // 新增的声优需要强制设置一遍id
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_va(id, name) VALUES (?, ?)`, [va.id, va.name]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO r_va_work(va_id, work_id) VALUES (?, ?)`, [va.id, workId]);
    } 
  }

  // 修改社团
  if (someMetadata.circle) {
    const circle = someMetadata.circle;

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
    
    console.log("update circle data");
    // 更新社团，并标记当前作品已经被自定义过，其他刷新meta的时候不要修改这个作品
    await trx('t_work')
    .where('id', '=', workId)
    .update({
      circle_id: circle.id,
      is_custom_meta: 1,
    });
  }
});

// 为新的自定义社团，分配社团id和作品id
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fillNewCustomMetaInfo = (someMetadata: any) => knex.transaction(async (trx) => {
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const updateWorkLyricStatus = (workId: any, new_status: any) => knex.transaction(async (trx) => {
  await trx('t_work')
    .where('id', '=', workId)
    .update({
      lyric_status: new_status,
    });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function updateWorkLocalLyricStatus(isContainLocalLyric: any, currentStatus: any, workId: any) {
  let toStatus = currentStatus;
  if (isContainLocalLyric && !currentStatus.includes("local")) {
    toStatus = currentStatus.includes("ai") ? "ai_local" : "local";
  } else if (!isContainLocalLyric && currentStatus.includes("local")) {
    toStatus = currentStatus.includes("ai") ? "ai" : "";
  }
  if (toStatus !== currentStatus) {
    console.log('update local lyric status: ', workId, toStatus);
    await updateWorkLyricStatus(workId, toStatus);
    return true;
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function updateWorkAILyricStatus(isContainAILyric: any, currentStatus: any, workId: any) {
  let toStatus = currentStatus;
  if (isContainAILyric && !currentStatus.includes("ai")) {
    toStatus = currentStatus.includes("local") ? "ai_local" : "ai";
  } else if (!isContainAILyric && currentStatus.includes("ai")) {
    toStatus = currentStatus.includes("local") ? "local" : "";
  }
  if (toStatus !== currentStatus) {
    await updateWorkLyricStatus(workId, toStatus);
    return true;
  }
  return false;
}

/**
 * Fetches metadata for a specific work id.
 * @param {Number} id Work identifier.
 * @param {String} username 'admin' or other usernames for current user
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getWorkMetadata = async (id: any, username: any) => {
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const cleanupOrphans = async (trxProvider: any, circle: any, tags: any, vas: any)  => {
  const trx = await trxProvider();
  const getCount = (tableName: string, colName: string, colValue: unknown) => new Promise<number>((resolveCount, rejectCount) => {
    trx(tableName)
      .select(colName)
      .where(colName, '=', colValue)
      .count()
      .first()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .then((res: any) => res['count(*)'])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .then((count: any) => resolveCount(count))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .catch((err: any) => rejectCount(err));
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
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .catch((err: any) => rejectCircle(err));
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const deleteWorkTranslateTasks = async (work_id: any, trxProvider: any) => {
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const removeWork = async (id: any, trxProvider: any) => {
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
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tags.map((tag: any) => tag.tag_id),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vas.map((va: any) => va.va_id),
    );
};

/**
 * @param {Number} nsfw 0所有年龄分级，1仅全年龄，2仅十八禁
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function nsfwFilter(nsfw: any, knexQuery: any) {
  switch(nsfw) {
    case 1: return knexQuery.where('nsfw', '=', false); // 全年龄
    case 2: return knexQuery.where('nsfw', '=', true); // 仅R18
    default: return knexQuery; // 无年龄限制
  }
}

/**
 * @param {String} lyricFilter
 * lyricFilter should be string of options, like "ai_local", "local", "local_no", "ai_local_no"
 * condition is OR
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lyricFilter(lyricFilter: any, knexQuery: any) {

  const raw = lyricFilter
    .trim()
    .split("_")
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((x: any) => x.length > 0)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((x: any) => ["local", "ai", "no"].includes(x))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((x: any) => x === "no"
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


const AdvanceSearchCondType = {
  UNKNOWN: 0,
  FUZZY: 1, // 全文模糊搜索，包括标题，
  VA: 2,
  TAG: 3,
  CIRCLE: 4,
  CODE: 5,
};
// 高级搜索功能，支持多关键字聚合搜索
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function advanceSearch(conditions: any, username: any) {
  const intersectQueryList = [];
  for (let cond of conditions) {
    const data = cond.d;
    if (cond.t === AdvanceSearchCondType.FUZZY) {
      // 全文模糊搜索
      // console.log("cond hit")
      // 构建模糊匹配，返回work_id query
      const circleIdQuery = knex('t_circle').select('id').where('name', 'like', `%${data}%`);
      const tagIdQuery = knex('t_tag').select('id').where('name', 'like', `%${data}%`);
      const vaIdQuery = knex('t_va').select('id').where('name', 'like', `%${data}%`);

      const workIdQuery =
        knex('t_work').select('id as work_id') // 用work_id这个名字来统一所有搜索到的作品id
          .where('title', 'like', `%${data}%`) // 作品标题名模糊匹配
          .orWhere('circle_id', 'in', circleIdQuery) // 社团名模糊匹配
          .union([
            knex('r_tag_work').select('work_id').where('tag_id', 'in', tagIdQuery), // 标签模糊匹配
            knex('r_va_work').select('work_id').where('va_id', 'in', vaIdQuery), // 声优模糊匹配
          ]);

      intersectQueryList.push(workIdQuery);
      // console.log("cond sql = ", workIdQuery.toString())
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
      const searchCode = data;
      let workIdQuery = knex('t_work').select('id as work_id');
      if (/^(RJ|BJ|VJ|CC)\d+/i.test(searchCode)) { // search with RJ.../BJ.../VJ...
        const idNumber = codeToIdNumber(searchCode);
        workIdQuery = workIdQuery.where('id', '=', idNumber);
      } else if (/^\d+/.test(searchCode)) { // search only with numbers
        const idNumber = parseInt(searchCode);
        workIdQuery = workIdQuery.where('id', '=', idNumber);
        ID_TYPE_LIST.forEach((_, idTypeNumber) => {
          if (idTypeNumber === 0) return;
          workIdQuery = workIdQuery.orWhere('id', '=', idTypeNumber * idSplitter + idNumber);
        });
      } else {
        continue; // do not add workIdQuery if searchCode is not whether RJ... or pure number
      }
      intersectQueryList.push(workIdQuery);
    }
  }

  const ratingSubQuery = knex('t_review')
    .select(['t_review.work_id', 't_review.rating'])
    .join('t_work', 't_work.id', 't_review.work_id')
    .where('t_review.user_name', username).as('userrate');

  // 最终返回的work数据源
  let query = knex('staticMetadata').select(['staticMetadata.*', 'userrate.rating AS userRating'])
    .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id');

  // 关联作品搜索
  const originalWorkIds = intersectQueryList.reduce(
    // 将前面的多个查询条件通过andWhere叠加
    (accQuery, idQuery) => accQuery.andWhere("id", "in", idQuery), 
    knex('t_work').select('original_work_id'),
  );
  const relatedWorkIds = query.andWhere("original_work_id", "in", originalWorkIds);

  // const queryWithConditions = intersectQueryList.reduce((accQuery, idQuery) => accQuery.andWhere("id", "in", idQuery), query)
  // console.log("advance search query = ", queryWithConditions.toString())
  return relatedWorkIds;
}

/**
 * 根据关键字查询音声
 * @param {String} keyword
 */
const getWorksByKeyWord = (username = 'admin', keyword: string) => {
  const ratingSubQuery = knex('t_review')
  .select(['t_review.work_id', 't_review.rating'])
  .join('t_work', 't_work.id', 't_review.work_id')
  .where('t_review.user_name', username).as('userrate');

  const codeRegex = /(RJ|BJ|VJ)?(\d{6,8})/i;
  const searchCode = keyword.match(codeRegex) ? keyword.match(codeRegex)[0].toUpperCase() : '';
  if (searchCode) {
    let query = knex('staticMetadata').select(['staticMetadata.*', 'userrate.rating AS userRating'])
        .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id');

    if (/^[a-zA-Z]{2}/.test(searchCode)) { // search with RJ.../BJ.../VJ...
      const idNumber = codeToIdNumber(searchCode);
      query = query.where('id', '=', idNumber);
    } else { // search only with numbers
      const idNumber = parseInt(searchCode);
      query = query.where('id', '=', idNumber);
      ID_TYPE_LIST.forEach((_, idTypeNumber) => {
        if (idTypeNumber === 0) return;
        query = query.orWhere('id', '=', idTypeNumber * idSplitter + idNumber);
      });
    }
    return query;
  }

  const circleIdQuery = knex('t_circle').select('id').where('name', 'like', `%${keyword}%`);

  const tagIdQuery = knex('t_tag').select('id').where('name', 'like', `%${keyword}%`);
  const vaIdQuery = knex('t_va').select('id').where('name', 'like', `%${keyword}%`);

  const workIdQuery = knex('r_tag_work').select('work_id').where('tag_id', 'in', tagIdQuery).union([
    knex('r_va_work').select('work_id').where('va_id', 'in', vaIdQuery)
  ]);


  return knex('staticMetadata').select(['staticMetadata.*', 'userrate.rating AS userRating'])
    .leftJoin(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id')
    .where('title', 'like', `%${keyword}%`)
    .orWhere('circle_id', 'in', circleIdQuery)
    .orWhere('id', 'in', workIdQuery);
};

/**
 * 获取所有社团/标签/声优的元数据列表
 * @param {Starting} field ['circle', 'tag', 'va'] 中的一个
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getLabels = (field: any) => {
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const createUser = (user: any) => knex.transaction(trx => trx('t_user')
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const updateUserPassword = (user: any, newPassword: any) => knex.transaction(trx => trx('t_user')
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const resetUserPassword = (user: any) => knex.transaction(trx => trx('t_user')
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const deleteUser = (users: any) => knex.transaction(trx => trx('t_user')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  .where('name', 'in', users.map((user: any) => user.name))
  .del());


// 添加星标或评语或进度
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const updateUserReview = async (username: any, workid: any, rating: any, review_text = '', progress = '', starOnly = true, progressOnly= false) => knex.transaction(async(trx) => {
    //UPSERT
    if (starOnly) {
      await trx.raw('UPDATE t_review SET rating = ?, updated_at = CURRENT_TIMESTAMP WHERE user_name = ? AND work_id = ?;', [rating, username, workid]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_review (user_name, work_id, rating) VALUES (?, ?, ?);`, [username, workid, rating]);
    } else if (progressOnly) {
      await trx.raw('UPDATE t_review SET progress = ?, updated_at = CURRENT_TIMESTAMP WHERE user_name = ? AND work_id = ?;', [progress, username, workid]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_review (user_name, work_id, progress) VALUES (?, ?, ?);`, [username, workid, progress]);
    } else {
      await trx.raw('UPDATE t_review SET rating = ?, review_text = ?, progress = ?, updated_at = CURRENT_TIMESTAMP WHERE user_name = ? AND work_id = ?;', [rating, review_text, progress, username, workid]);
      await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_review (user_name, work_id, rating, review_text, progress) VALUES (?, ?, ?, ?, ?);`, [username, workid, rating, review_text, progress]);
    }
});

// 删除星标、评语及进度
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const deleteUserReview = (username: any, workid: any) => knex.transaction(trx => trx('t_review')
  .where('user_name', '=', username)
  .andWhere('work_id', '=', workid)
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

  if (orderBy == "updated_at") {
    // 这里排序应该是按照review updated_at时间，注意t_work/staticMetadata中也有updated_at
    orderBy = "review_updated_at";
  }
  let query = () => knex('staticMetadata')
    .select(['staticMetadata.*', 'userrate.userRating', 'userrate.review_text', 'userrate.progress', 'review_updated_at', 'userrate.user_name'])
    .join(ratingSubQuery, 'userrate.work_id', 'staticMetadata.id')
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const updatePlayHistroy = async (username: any, work_id: any, state: any) => knex.transaction(async(trx) => {
  await trx.raw(`${dbSpecifiedFunctionName.insertOrIgnore} INTO t_play_histroy (user_name, work_id, state) VALUES (?, ?, ?);`, [username, work_id, state]);
  await trx.raw('UPDATE t_play_histroy SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE user_name = ? AND work_id = ?;', [state, username, work_id]);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function deletePlayHistroy(username: any, work_id: any) {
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const createTranslateTask = async (work_id: any, audio_path: any) => {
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getTranslateTasks = (work_id: any, file_name: any, status_arr: any) => {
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function markWorkAILyricStatus(work_id: any, username: any, hasLyric: any) {
  const workList = await getWorkMetadata(work_id, username);
  const work = workList[0];

  await updateWorkAILyricStatus(hasLyric, work.lyric_status, work.id);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getWorkMemo(work_id: any) {
  const work = await knex('t_work')
    .select('id', 'memo')
    .where('id', '=', work_id)
    .first();

  return ensureIsJsonObject(work.memo);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function setWorkMemo(work_id: any, memo: any) {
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function countQuery(query: any, column: any) {
  return (await knex.from(query.as("temp")).count(column, {as: "count"}))[0].count;
}

export {
  knex, insertWorkMetadata, getWorkMetadata, removeWork, getWorksBy, getWorksByKeyWord, updateWorkMetadata,
  updateWorkLyricStatus,
  updateWorkLocalLyricStatus, updateWorkAILyricStatus,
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