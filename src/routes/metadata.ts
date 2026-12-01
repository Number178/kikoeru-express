import path from 'path';
import fs from 'fs';
import express from 'express';
const router = express.Router();
import { param, query } from 'express-validator';
import {
  advanceSearch, AdvanceSearchCondType, countQuery, getLabels, getMetadata, getWorkMetadata, getWorksBy,
  keywordToSearchConditions, knex, lyricFilter, nsfwFilter, removeWork, setWorkMemo,
  uncensorDlsiteTags, updateWorkScanLyricStatus,
} from '../database/db';
import { config } from '../config';
import normalize from './utils/normalize';
import { isValidRequest } from './utils/validate';
import { scrapeWorkMemoLight, tracksMissingDuration, fixGBKShiftJISEncodingBug, getTrackList, toTree, parseWorkMemo, naturalSortTree, getMaxAudioFileFolderForExtensions, assignImportantPathFlag, getCoverPath, deleteCoverImageFromDisk, consumeWorkScanNeeded, syncWorkTracks, migrateDurationsFromMemo, rowsMissingDuration } from '../filesystem/utils';
import { enqueueWorkScan } from '../filesystem/workScanQueue';
import { fetchCoverForWork } from '../filesystem/scannerModules';
import { codeToIdNumber, idNumberToCode } from '../filesystem/idConverter';
import { resolveWork, requireLocalRoot } from '../filesystem/backend/registry';
import { getTrackRows } from '../database/trackStore';
import { workCacheDir } from '../filesystem/audioCache';

const PAGE_SIZE = config.pageSize || 12;

// GET work cover image
router.get('/cover/:id',
  param('id').isInt(),
  (req, res, next) => {
    if(!isValidRequest(req, res)) return;
    const work_id = parseInt(req.params.id || "0");
    const type = req.query.type || 'main'; // 'main', 'sam', '240x240', '360x360'
    const coverPath = getCoverPath(work_id, type);
    res.sendFile(coverPath, (err) => {
      if (err) {
        res.sendFile(path.join(__dirname, '../static/no-image.jpg'), (err2) => {
          if (err2) {
            next(err2);
          }
        });
      }
    });
});

// GET work metadata
router.get('/work/:id',
  param('id').isInt(),
  (req: express.Request & { user?: { name: string, group: string } }, res, next) => {
    if(!isValidRequest(req, res)) return;

    let username = 'admin';
    if (config.auth) {
      username = req.user.name;
    }
    getWorkMetadata(Number(req.params.id), username)
      .then(work => {
        // work is an Array of length 1
        normalize(work);
        res.send(work[0]);
      })
      .catch(err => next(err));
  });

router.get('/workInfo/:code',
  param('code').isString(),
  (req: express.Request & { user?: { name: string, group: string } }, res, next) => {
    if(!isValidRequest(req, res)) return;

    const code = req.params.code;
    const id = codeToIdNumber(code);

    let username = 'admin';
    if (config.auth) {
      username = req.user.name;
    }
    getWorkMetadata(id, username)
      .then(work => {
        // work is an Array of length 1
        normalize(work);
        res.send(work[0]);
      })
      .catch(err => next(err));
  }
);

// GET track list in work folder
router.get('/tracks/:id',
  param('id').isInt(),
  async (req, res, next) => {
    if(!isValidRequest(req, res)) return;
    const work_id = Number(req.params.id);

    try {
      const work = await knex('t_work')
        .select('title', 'root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (loc) {
        try {
          const oldMemo = parseWorkMemo(work.memo);
          // sync：请求作品信息时做一次轻量同步（只按 rel_path 增删），保证新增文件立刻出现在列表里
          const tracks = await getTrackList(work_id, loc, { sync: true });
          // D4：打开作品时先把历史 memo 里的时长惰性迁移进 t_track（文件未变才采用），
          // 迁移后再读一次，t_track 是时长的唯一来源
          const migrated = await migrateDurationsFromMemo(work_id, oldMemo);
          // 迁移后 memo 不再保留时长字段（D4：memo 只留 isContainLyric 等作品级信息）
          if (oldMemo.duration !== undefined || oldMemo.mtime !== undefined || oldMemo.durationFail !== undefined) {
            const cleaned = { ...oldMemo };
            delete cleaned.duration;
            delete cleaned.mtime;
            delete cleaned.durationFail;
            await setWorkMemo(work_id, cleaned);
          }
          const finalTracks = migrated > 0 ? await getTrackList(work_id, loc) : tracks;
          // 还有音频没扫到时长，或本次发现 t_track 有增删 → 排入后台扫描队列（不阻塞本次响应，队列逐个作品处理）
          // priority：用户正在打开这个作品，插队优先扫，避免排在批量扫描后面
          if (tracksMissingDuration(finalTracks) || consumeWorkScanNeeded(work_id)) {
            enqueueWorkScan(work_id, { priority: true, reason: 'tracks-query' });
          }
          const tree = toTree(finalTracks, work.title, work.dir, loc.rootFolderName);
          naturalSortTree(tree);
          const pathArr = getMaxAudioFileFolderForExtensions(tree, config.importantWorkTreeOption);
          assignImportantPathFlag(tree, pathArr);
          res.send(tree);
        } catch (err) {
          console.error(err);
          res.status(500).send({error: '获取文件列表失败，请检查文件是否存在或重新扫描清理'});
        }
      } else {
        res.status(500).send({error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.`});
      }
    } catch (err) {
      next(err);
    }
});

// GET list of work ids without any search
router.get('/works', 
  query('page').optional({nullable: true}).isInt(),
  query('order').optional({nullable: true}).isIn(["release", "rating", "dl_count", "price", "rate_average_2dp", "review_count", "id", "created_at", "random", "betterRandom", "total_duration"]),
  query('sort').optional({nullable: true}).isIn(['desc', 'asc']),
  query('nsfw').optional({nullable: true}).isInt().isIn([0/* 无年龄限制 */, 1 /* 全年龄 */, 2 /* 仅R18 */]),
  query('seed').optional({nullable: true}).isInt(),
   
  async (req: express.Request & { user?: { name: string, group: string } }, res) => {
    if(!isValidRequest(req, res)) return;

    const currentPage = parseInt(req.query.page as string) || 1;
    // 通过 "音声id, 贩卖日, 评价, 用户评价, 售出数, 评论数量, 价格, 平均评价, 全年龄新作， 入库时间， 随机， 随机一个" 排序
    // ['id', 'release', 'rating', 'dl_count', 'review_count', 'price', 'rate_average_2dp', 'nsfw', 'created_at']
    const order = req.query.order || 'release';
    const sort = req.query.sort || 'desc';
    const nsfw = parseInt(req.query.nsfw as string || '0');
    const lyric = req.query.lyric || '';
    const offset = (currentPage - 1) * PAGE_SIZE;
    const username = config.auth ? req.user.name : 'admin';
    const shuffleSeed = req.query.seed ? req.query.seed : 7;

    try {
      const query = () => lyricFilter(lyric as string, nsfwFilter(nsfw as number, getWorksBy(username)));
      const totalCount = await countQuery(query(), 'id');

      let works = null;

      if (order === 'random') {
        // 随机排序+分页 hack
        works = await query().offset(offset).limit(PAGE_SIZE).orderByRaw('id % ?', [shuffleSeed]);
      } else if (order === 'betterRandom') {
        // 随心听专用，不支持分页
        works = await query().limit(1).orderByRaw('random()');
      } else {
        works = await query().offset(offset).limit(PAGE_SIZE).orderBy(order as string, sort as string)
        .orderBy([{ column: 'release', order: 'desc'}, { column: 'id', order: 'desc' }]);
      }

      works = normalize(works);
    
      res.send({
        works,
        pagination: {
          currentPage,
          pageSize: PAGE_SIZE,
          totalCount,
        }
      });
    } catch(err) {
      res.status(500).send({error: '服务器错误'});
      console.error(err);
      // next(err);
    }
});

// GET name of a circle/tag/VA
router.get('/:field(circle|tag|va)s/:id',
  param('field').isIn(['circle', 'tag', 'va']),
  (req, res, next) => {
    // In case regex matching goes wrong
    if(!isValidRequest(req, res)) return;

    return getMetadata({field: req.params.field, id: req.params.id})
      .then(item => {
        if (item) {
          res.send(item); 
        } else {
          const errorMessage= {
            'circle': `社团${req.params.id}不存在`,
            'tag': `标签${req.params.id}不存在`,
            'va': `声优${req.params.id}不存在`
          };
          res.status(404).send({error: errorMessage[req.params.field as 'circle' | 'tag' | 'va']});
        }
      })
      .catch(err => next(err));
});

 
router.get('/search', async (req: express.Request & { user?: { name: string, group: string } }, res) => {
  // const keyword = req.params.keyword ? req.params.keyword.trim() : '';
  const keyword = req.query.keyword ? (req.query.keyword as string).trim() : '';
  const isAdvance = 1 === parseInt(req.query.isAdvance as string || "0"); // 是否开启高级搜索模式

  const currentPage = parseInt(req.query.page as string) || 1;
  // 通过 "音声id, 贩卖日, 用户评价， 售出数, 评论数量, 价格, 平均评价, 全年龄新作" 排序
  // ['id', 'release', 'rating', 'dl_count', 'review_count', 'price', 'rate_average_2dp', 'nsfw']
  const order = req.query.order || 'release';
  const sort = req.query.sort || 'desc';
  const nsfw = parseInt(req.query.nsfw as string || '0'); 
  const lyric = req.query.lyric || '';
  const offset = (currentPage - 1) * PAGE_SIZE;
  const username = config.auth ? req.user.name : 'admin';
  const shuffleSeed = req.query.seed ? req.query.seed : 7;
  
  try {
    // 新旧客户端统一走同一套搜索：旧客户端的裸关键字先转成单条条件
    const conditions = isAdvance
      ? JSON.parse(keyword)
      : keywordToSearchConditions(keyword);
    const query = () => lyricFilter(lyric as string, nsfwFilter(nsfw as number,
      advanceSearch(conditions, username)
    ));

    const totalCount = await countQuery(query(), 'id');

    let works = null;

    if (order === 'random') {
      works = await query().offset(offset).limit(PAGE_SIZE).orderByRaw('id % ?', [shuffleSeed]);
    } else {
      works = await query().offset(offset).limit(PAGE_SIZE).orderBy(order as string, sort as string)
        .orderBy([{ column: 'release', order: 'desc'}, { column: 'id', order: 'desc' }]);
    }

    works = normalize(works);

    res.send({
      works,
      pagination: {
        currentPage,
        pageSize: PAGE_SIZE,
        totalCount: totalCount
      }
    });
  } catch(err) {
    res.status(500).send({error: '查询过程中出错'});
    console.error(err);
    // next(err);
  }
});

// GET list of work ids, restricted by circle/tag/VA
router.get('/:field(circle|tag|va)s/:id/works',
  param('field').isIn(['circle', 'tag', 'va']),
   
  async (req: express.Request & { user?: { name: string, group: string } }, res) => {
    // In case regex matching goes wrong
    if(!isValidRequest(req, res)) return;

    const currentPage = parseInt(req.query.page as string) || 1;
    // 通过 "音声id, 贩卖日, 用户评价, 售出数, 评论数量, 价格, 平均评价, 全年龄新作" 排序
    // ['id', 'release', 'rating', 'dl_count', 'review_count', 'price', 'rate_average_2dp, 'nsfw']
    const order = req.query.order || 'release';
    const sort = req.query.sort || 'desc'; // ['desc', 'asc]
    const nsfw = parseInt(req.query.nsfw as string || '0'); 
    const lyric = req.query.lyric || '';
    const offset = (currentPage - 1) * PAGE_SIZE;
    const username = config.auth ? req.user.name : 'admin';
    const shuffleSeed = req.query.seed ? req.query.seed : 7;

    try {
      const field = req.params.field as 'circle' | 'tag' | 'va';
      const conditionType = field === 'circle'
        ? AdvanceSearchCondType.CIRCLE
        : field === 'tag'
          ? AdvanceSearchCondType.TAG
          : AdvanceSearchCondType.VA;
      const query = () => lyricFilter(lyric as string, nsfwFilter(nsfw as number,
        advanceSearch([{ t: conditionType, d: req.params.id as string }], username)
      ));
      const totalCount = await countQuery(query(), 'id');

      let works = null;

      if (order === 'random') {
        works = await query().offset(offset).limit(PAGE_SIZE).orderByRaw('id % ?', [shuffleSeed]);
      } else {
        works = await query().offset(offset).limit(PAGE_SIZE).orderBy(order as string, sort as string)
        .orderBy([{ column: 'release', order: 'desc'}, { column: 'id', order: 'desc' }]);
      }

      works = normalize(works);

      res.send({
        works,
        pagination: {
          currentPage,
          pageSize: PAGE_SIZE,
          totalCount: totalCount
        }
      });
    } catch(err) {
      res.status(500).send({error: '查询过程中出错'});
      console.error(err);
      // next(err);
    }
});

// GET list of circles/tags/VAs
router.get('/:field(circle|tag|va)s/',
  param('field').isIn(['circle', 'tag', 'va']),
  (req, res, next) => {
    // In case regex matching goes wrong
    if(!isValidRequest(req, res)) return;

    const field = req.params.field;
    getLabels(field)
      .orderBy(`name`, 'asc')
      .then(list => res.send(list))
      .catch(err => next(err));
});

router.post('/uncensor/tags', async function(req, res) {
  console.log("uncensor tags name");
  await uncensorDlsiteTags();
  res.send({ result: "finished" });
});

// 刷新单个作品文件夹中的文件信息记录，例如音频文件发生变动后，通过这个请求重新扫描
// 本接口只做轻量扫描（文件清单/mtime/字幕）并立即返回；音频时长等由后台扫描队列补扫（见 filesystem/workScanQueue）
router.post('/work/scan/:id',
  param('id').isInt(),
  async function(req, res) {
    if(!isValidRequest(req, res)) return;

    const work_id = parseInt(req.params.id);
    try {
      const work = await knex('t_work')
        .select('root_folder', 'dir', 'lyric_status', 'memo')
        .where('id', '=', work_id)
        .first();
      const loc = resolveWork(work);
      if (!loc) {
        res.status(500).send({error: "扫描作品文件失败，没有找到rootFolder: " + work.root_folder});
        return;
      }
      const oldMemo = parseWorkMemo(work.memo);
      const { memo } = await scrapeWorkMemoLight(loc);
      await setWorkMemo(work_id, memo);
      await updateWorkScanLyricStatus(work_id, !!memo.isContainLyric, !!memo.isContainWritebackLyric); // 尝试更新歌词状态
      // 同步 t_track：用户手动扫描，包含非音频文件的新增/删除（全量 stat 更新属性）
      await syncWorkTracks(work_id, loc);
      // D4：顺手把历史 memo 的时长迁移进 t_track（文件未变才采用）
      await migrateDurationsFromMemo(work_id, oldMemo);
      const rows = await getTrackRows(work_id);
      const workScanQueued = rowsMissingDuration(rows);
      // priority：用户手动重扫该作品，插队优先处理（时长等文件信息由队列统一补扫）
      if (workScanQueued) enqueueWorkScan(work_id, { priority: true, reason: 'manual-rescan' });
      res.send({ memo, workScanQueued });
    } catch (err) {
      console.error(err);
      res.status(500).send({error: "刷新作品本地文件失败：" + err.message});
    }
  } 
);

// 抓取单个作品的缺失封面（作品详情页「抓取封面」按钮）
router.post('/work/:id/cover',
  param('id').isInt(),
  async function(req, res) {
    if(!isValidRequest(req, res)) return;

    const work_id = parseInt(req.params.id);
    try {
      const result = await fetchCoverForWork(work_id);
      if (result === 'added') {
        res.send({ result, message: '封面抓取完成' });
      } else if (result === 'skipped') {
        res.send({ result, message: '封面已完整，或 DLsite/ASMR ONE 无可用封面' });
      } else {
        res.status(500).send({ error: '封面抓取失败（DLsite/ASMR ONE 均无可用封面）' });
      }
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: "抓取封面失败：" + err.message });
    }
  }
);

router.post('/work/fix/gbk/:id',
  param('id').isInt(),
  async (req, res) => {
    if(!isValidRequest(req, res)) return;
    const work_id = req.params.id;

    try {
      const work = await knex('t_work')
        .select('title', 'root_folder', 'dir', 'lyric_status', 'memo')
        .where('id', '=', work_id)
        .first();

      const loc = resolveWork(work);
      if (loc) {
        // 修复乱码会重命名文件：远程只读媒体库不支持（由外层 catch 转成 501）
        const workdir = requireLocalRoot(loc, '修复文件名乱码');
        try {
          await fixGBKShiftJISEncodingBug(workdir);

          const oldMemo = parseWorkMemo(work.memo);
          const { memo } = await scrapeWorkMemoLight(loc);
          await setWorkMemo(work_id, memo);
          await updateWorkScanLyricStatus(work_id, !!memo.isContainLyric, !!memo.isContainWritebackLyric); // 尝试更新歌词状态
          await syncWorkTracks(work_id, loc);
          // 文件名已改变 → 旧 memo 的时长 key 多已失效，migrate 只会命中未变文件
          await migrateDurationsFromMemo(work_id, oldMemo);
          const rows = await getTrackRows(work_id);
          const workScanQueued = rowsMissingDuration(rows);
          // 文件名已改变，交给后台扫描队列重扫（含时长）
          if (workScanQueued) enqueueWorkScan(work_id, { priority: true, reason: 'gbk-fix' });
          res.send({ memo, workScanQueued });
        } catch (err) {
          res.status(500).send({error: '修复乱码文件夹出现错误' + err.message});
        }
      } else {
        res.status(500).send({error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.`});
      }
    } catch (err) {
      // 远程只读媒体库：返回 501 而不是被吞成 500
      if (err.name === 'UnsupportedOnRemoteError') {
        res.status(501).send({ error: err.message, remoteReadonly: true });
        return;
      }
      console.error(err);
      res.status(500).send({error: "修复乱码问题失败：" + err.message});
    }
});

// DELETE work record, optionally delete local files
router.delete('/work/:id',
  param('id').isInt(),
  async (req, res, _next) => {
    if (!isValidRequest(req, res)) return;

    const work_id = parseInt(req.params.id);
    const deleteFiles = req.query.deleteFiles === 'true';

    try {
      const work = await knex('t_work')
        .select('root_folder', 'dir', 'title')
        .where('id', '=', work_id)
        .first();

      if (!work) {
        res.status(404).send({ error: `作品 id=${work_id} 不存在` });
        return;
      }

      let loc = null;
      try { loc = resolveWork(work); } catch { /* 媒体库已从配置中移除 */ }

      // 远程只读媒体库不删除实际文件，只清理数据库记录与本地封面
      const remoteFilesKept = deleteFiles && loc !== null && !loc.writable;
      if (deleteFiles && loc && loc.writable) {
        const workFolderPath = requireLocalRoot(loc, '删除作品文件');
        if (fs.existsSync(workFolderPath)) {
          fs.rmSync(workFolderPath, { recursive: true, force: true });
          console.log(`已删除本地文件: ${workFolderPath}`);
        }
      }

      // 删除封面图片
      try {
        deleteCoverImageFromDisk(idNumberToCode(work_id));
      } catch (e) {
        console.warn(`删除封面失败: ${(e as Error).message}`);
      }

      // 删除数据库记录
      await knex.transaction(async (trx) => { await removeWork(work_id, async () => trx); });

      res.send({
        success: true,
        message: remoteFilesKept
          ? `作品 "${work.title}" 的数据库记录已删除；该作品位于只读的远程媒体库，实际文件未删除`
          : `作品 "${work.title}" 已删除`,
        remoteFilesKept,
      });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: '删除作品失败：' + (err as Error).message });
    }
  }
);

// GET work file location info
router.get('/work/:id/fileinfo',
  param('id').isInt(),
  async (req, res, _next) => {
    if (!isValidRequest(req, res)) return;

    const work_id = parseInt(req.params.id);

    try {
      const work = await knex('t_work')
        .select('root_folder', 'dir')
        .where('id', '=', work_id)
        .first();

      if (!work) {
        res.status(404).send({ error: `作品 id=${work_id} 不存在` });
        return;
      }

      let loc = null;
      try { loc = resolveWork(work); } catch { /* 媒体库已从配置中移除 */ }

      const rootFolderConfig = config.rootFolders.find(rf => rf.name === work.root_folder);
      const remoteConfig = rootFolderConfig && rootFolderConfig.type === 'openlist' ? rootFolderConfig : null;

      // 远程媒体库没有本地绝对路径。此处**必须保证 path 是字符串而不是 null**：
      // 既有客户端（如 Kiiteru 的 WorkFileRootFolder.path）把它声明为非可选 String，
      // 收到 null 会导致整个 fileinfo 响应解码失败，表现为"加载文件信息失败"。
      // 因此远程库返回 OpenList 上的位置（url + basePath）作为展示用的路径。
      const remoteBase = remoteConfig
        ? `${remoteConfig.url.replace(/\/+$/, '')}${remoteConfig.basePath.startsWith('/') ? '' : '/'}${remoteConfig.basePath}`
        : '';
      const localRootPath = loc ? loc.provider.getLocalPath('') : null;
      const localFullPath = loc ? loc.provider.getLocalPath(loc.workRelPath) : null;

      const path = localRootPath || remoteBase || '';
      // fullPath 在客户端是可选的；远程库给出完整的 OpenList 位置，便于展示
      const fullPath = localFullPath || (remoteBase && loc ? `${remoteBase}/${loc.workRelPath}` : null);

      res.send({
        rootFolder: loc ? {
          name: loc.rootFolderName,
          path,
          // 以下为新增字段（既有客户端会忽略）：供管理后台做只读降级判断
          type: loc.provider.kind,
          writable: loc.provider.writable,
          url: remoteConfig ? remoteConfig.url : undefined,
          basePath: remoteConfig ? remoteConfig.basePath : undefined,
        } : null,
        dir: work.dir,
        fullPath,
        writable: loc ? loc.writable : false,
      });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: '获取文件信息失败：' + (err as Error).message });
    }
  }
);

// GET work internal data —— 供管理后台「作品数据检查」面板展示：媒体库/路径 + t_track 明细 + 缓存登记
// 纯只读接口，不改动任何数据；t_track 与 t_work.memo 的时长并存展示，便于对照迁移进度。
router.get('/work/:id/trackinfo',
  param('id').isInt(),
  async (req, res, _next) => {
    if (!isValidRequest(req, res)) return;

    const work_id = parseInt(req.params.id);

    try {
      const work = await knex('t_work')
        .select('id', 'title', 'root_folder', 'dir', 'track_max_seq')
        .where('id', '=', work_id)
        .first();

      if (!work) {
        res.status(404).send({ error: `作品 id=${work_id} 不存在` });
        return;
      }

      let loc = null;
      try { loc = resolveWork(work); } catch { /* 媒体库已从配置中移除 */ }

      const rootFolderConfig = config.rootFolders.find(rf => rf.name === work.root_folder);
      const remoteConfig = rootFolderConfig && rootFolderConfig.type === 'openlist' ? rootFolderConfig : null;
      const remoteBase = remoteConfig
        ? `${remoteConfig.url.replace(/\/+$/, '')}${remoteConfig.basePath.startsWith('/') ? '' : '/'}${remoteConfig.basePath}`
        : '';

      // t_track 表可能尚未迁移（旧库）：不报错，返回空明细并提示
      let rows: Awaited<ReturnType<typeof getTrackRows>> = [];
      let trackTableReady = true;
      try {
        rows = await getTrackRows(work_id);
      } catch (err) {
        trackTableReady = false;
        console.error('读取 t_track 失败（可能尚未执行迁移）：', err);
      }

      const cacheDir = workCacheDir(config.audioCacheFolderDir, work_id);

      const tracks = rows.map((row) => {
        // t_track.rel_path 相对作品目录；rootRelPath 是相对媒体库根的路径（provider 使用 / 排查用）
        const relPath = row.rel_path;
        const rootRelPath = loc ? path.posix.join(loc.workRelPath, relPath) : relPath;

        // 顺带核对 waveform 登记与实际文件是否一致（只 stat，不读取内容）
        let waveformFile: { path: string; exists: boolean; size: number; mtime: number } | null = null;
        if (row.waveform_path) {
          const abs = path.join(config.audioCacheFolderDir, row.waveform_path);
          try {
            const st = fs.statSync(abs);
            waveformFile = { path: abs, exists: true, size: st.size, mtime: st.mtimeMs };
          } catch {
            waveformFile = { path: abs, exists: false, size: 0, mtime: 0 };
          }
        }

        return {
          id: Number(row.id),
          seq: Number(row.seq),
          relPath,
          rootRelPath,
          ext: row.ext,
          fileType: row.file_type,
          size: Number(row.size),
          mtime: Number(row.mtime),
          duration: row.duration,
          durationProbeMtime: row.duration_probe_mtime,
          sampleRate: row.sample_rate,
          channels: row.channels,
          bitRate: row.bit_rate,
          lufs: row.lufs,
          lufsUpdatedAt: row.lufs_updated_at,
          waveformPath: row.waveform_path,
          waveformFormat: row.waveform_format,
          waveformResolution: row.waveform_resolution,
          waveformUpdatedAt: row.waveform_updated_at,
          transcode: row.transcode,
          createdAt: (row as unknown as { created_at?: string }).created_at ?? null,
          updatedAt: (row as unknown as { updated_at?: string }).updated_at ?? null,
          waveformFile,
        };
      });

      const summary = {
        total: tracks.length,
        audio: tracks.filter(t => t.fileType === 'audio').length,
        withDuration: tracks.filter(t => t.duration !== null && t.duration !== undefined).length,
        withLufs: tracks.filter(t => t.lufs !== null && t.lufs !== undefined).length,
        withWaveform: tracks.filter(t => !!t.waveformPath).length,
        withTranscode: tracks.filter(t => t.transcode !== null && t.transcode !== undefined).length,
        totalSize: tracks.reduce((sum, t) => sum + (t.size || 0), 0),
      };

      res.send({
        work: {
          id: Number(work.id),
          title: work.title,
          dir: work.dir,
          trackMaxSeq: work.track_max_seq,
        },
        mediaLibrary: {
          name: loc ? loc.rootFolderName : work.root_folder,
          type: loc ? loc.provider.kind : (remoteConfig ? 'openlist' : 'local'),
          writable: loc ? loc.writable : false,
          absolutePath: (loc ? loc.provider.getLocalPath('') : null) || remoteBase || '',
          url: remoteConfig ? remoteConfig.url : undefined,
          basePath: remoteConfig ? remoteConfig.basePath : undefined,
        },
        paths: {
          dir: work.dir,
          fullPath: loc ? loc.provider.getLocalPath(loc.workRelPath) : (remoteBase || null),
          cacheDir,
        },
        trackTableReady,
        summary,
        tracks,
      });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: '获取作品内部数据失败：' + (err as Error).message });
    }
  }
);

export default router;