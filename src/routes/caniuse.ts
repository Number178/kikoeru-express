import express from 'express';
const router = express.Router();
import { query } from 'express-validator';
import { isValidRequest } from './utils/validate';

/**
 * 服务器能力探测（辅助接口）。
 *
 * 客户端判断「某功能是否可用」不应只依赖 version：接口可能被移植、回退或按需编译，
 * 版本号相同不代表能力相同。改成显式查询：
 *
 *   GET /api/caniuse?apiName=waveform
 *   GET /api/caniuse?apiName=waveform&apiName=luft          （重复传参）
 *   GET /api/caniuse?apiName=waveform,luft                 （逗号分隔）
 *
 *   -> { "results": [ { "apiName": "waveform", "supported": true },
 *                      { "apiName": "luft",     "supported": false } ] }
 *
 * - apiName 至少一个；大小写不敏感，回显原始写法。
 * - 去重（大小写不敏感），保持首次出现顺序。
 * - 不认识的能力返回 supported:false（不是错误）；一个都没传返回 400。
 *
 * 能力清单（含每项的含义与相关代码指引）见下方 SUPPORTED_CAPABILITIES。
 * 接口本身的通用说明 / 客户端用法见 .ai/knownledge/服务器能力探测接口caniuse.md。
 */
const SUPPORTED_CAPABILITIES = new Set([
  /**
   * waveform —— 方案 B 波形接口（KWAV v4 紧凑二进制 + SSE 进度），已并入统一任务路由。
   * 相关实现：
   *   - src/routes/media-process.ts：`POST /task/waveform/start/:id/:seq`（发起，立即返回、幂等）、
   *     `GET /task/waveform/status/:id/:seq`（查状态）、`GET /task/waveform/stream_notify/:id/:seq`（SSE，只订阅不发起）、
   *     `GET /task/waveform/result/:id/:seq`（就绪 200 KWAV / 进行中 202 not_ready / 未就绪 404，支持 resolution 合并）
   *   - src/filesystem/audioWaveform.ts：ffmpeg 流式 PCM 聚合（可选 onProgress）
   *   - src/filesystem/waveformCodec.ts：KWAV 编解码
   * 客户端说明：.ai/knownledge/waveform接口与KWAV二进制格式.md
   */
  'waveform',

  /**
   * total_duration_order —— 作品列表/搜索支持按 total_duration（总时长）排序。
   * 相关实现：
   *   - src/routes/metadata.ts：`/works` 的 order 白名单含 `total_duration`（`/search` 无白名单）
   *   - src/database/views.ts：staticMetadata.total_duration = SUM(t_track.duration)
   */
  'total_duration_order',

  /**
   * loudnorm_version_2 —— loudnorm 新接口：状态查询 / 发起 / SSE 进度 / 结果（对标 transcode）。
   * 相关实现：
   *   - src/routes/media-process.ts 统一任务路由：`GET /task/loudnorm/status/:id/:seq`（查状态）、
   *     `POST /task/loudnorm/start/:id/:seq`（发起，立即返回、幂等）、
   *     `GET /task/loudnorm/stream_notify/:id/:seq`（SSE，只订阅不发起）、
   *     `GET /task/loudnorm/result/:id/:seq`（返回 loudnorm JSON）；startLoudnormTask
   *   - src/filesystem/audioProcessor.ts：calculateLUFSReadOnly（ebur128 只读统计，可选 onProgress）
   * 注意：旧的 `GET /calculate/loudnorm/:id/:hash` 保持原阻塞行为（无 version 参数），与新接口共用同一 loudnormRegistry 去重。
   */
  'loudnorm_version_2',

  /**
   * transcode_version_2 —— transcode 新接口：状态查询 / 发起 / SSE 进度 / 结果。
   * 相关实现：
   *   - src/routes/media-process.ts 统一任务路由：`GET /task/transcode/status/:id/:seq`、
   *     `POST /task/transcode/start/:id/:seq`（立即返回、幂等）、
   *     `GET /task/transcode/stream_notify/:id/:seq`（SSE）、
   *     `GET /task/transcode/result/:id/:seq`（下载 m4a 产物）；startTranscodeTask
   *   - 底层 doTranscodeOrReadFromCache、通用 TaskRegistry 与任务状态都在 src/routes/media-process.ts；旧的 `/transcode`、`/pre-transcode` 改用同一 registry，行为不变
   */
  'transcode_version_2',

  /**
   * scan_log_delta —— 扫描日志/结果改为**增量**推送，不再每次发全量累积数组。
   * 相关实现：
   *   - src/filesystem/scannerLogger.ts：SCAN_MAIN_LOGS / SCAN_RESULTS / SCAN_FAILED_TASKS
   *     携带单条 `[entry]` 且 `append: true`；SCAN_TASKS 新增/更新为
   *     `{ tasks: [task], append: true }`，删除为 `{ tasks: [], removed: [rjcode] }`；
   *     SCAN_INIT_STATE 仍回放一份有上限的快照（SCAN_LOG_LIMITS，mainLogs/results 各 1000、
   *     failedTasks 200、单任务日志 100）。
   *   - src/socket.ts：把子进程的增量事件原样转发；src/filesystem/workScanQueue.ts 的
   *     主进程作品文件扫描日志也按同一协议（单条 SCAN_MAIN_LOGS）下发。
   * 客户端用法：supported=true 时按 append/removed 追加/删除；false 时说明服务器仍会
   * 发送全量快照，客户端应按整包替换（旧行为）。kikoeru-quasar Scanner.vue 同时兼容两种。
   */
  'scan_log_delta',

  /**
   * playlists —— 作品级私有播放列表（多对多、手动排序、自定义 4:3 封面）。
   * 相关实现：
   *   - src/routes/playlists.ts：`/api/playlists` CRUD、成员增删/排序、
   *     `GET/POST/DELETE /api/playlists/:id/cover`；
   *   - src/database/playlistStore.ts：t_playlist / r_playlist_work 数据访问；
   *   - src/filesystem/playlistCover.ts：封面 4:3 校验与文件存储。
   * 客户端用法：supported=true 时显示「我的收藏 → 播放列表」tab 和作品入口；
   * false 时隐藏入口。列表只存作品引用，不提供列表级播放。
   */
  'playlists',

  /**
   * work_files —— 作品内文件管理（仅本地媒体库）。
   * 相关实现：
   *   - src/routes/workFiles.ts：`GET /api/files/:id/tree|download|content`、
   *     `POST /api/files/:id/rename|mkdir|move|copy|delete|upload|fix-gbk`；
   *   - src/filesystem/workFileManager.ts：路径安全、磁盘操作、t_track/t_translate_task 路径对账、
   *     GBK 乱码预览与修复。
   * 客户端用法：supported=true 且 `GET /api/work/:id/fileinfo` 的 writable=true 时，
   * 在作品文件树右键菜单显示重命名/新建文件夹/移动/拷贝/删除/上传/修复 GBK。
   * 远程媒体库返回 501（remoteReadonly=true），客户端应隐藏或禁用入口。
   */
  'work_files',
]);

router.get('/',
  query('apiName').exists(),
  (req, res) => {
    if (!isValidRequest(req, res)) return;

    const raw = req.query.apiName;
    const names: string[] = [];
    const collect = (value: unknown) => {
      if (value === undefined || value === null) return;
      for (const piece of String(value).split(',')) {
        const name = piece.trim();
        if (name) names.push(name);
      }
    };
    if (Array.isArray(raw)) raw.forEach(collect);
    else collect(raw);

    const seen = new Set<string>();
    const results: Array<{ apiName: string; supported: boolean }> = [];
    for (const name of names) {
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ apiName: name, supported: SUPPORTED_CAPABILITIES.has(key) });
    }

    if (results.length === 0) {
      res.status(400).send({ error: 'apiName 不能为空' });
      return;
    }
    res.send({ results });
  }
);

export default router;
