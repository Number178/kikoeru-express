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
   * waveform —— 方案 B 波形接口（KWAV v4 紧凑二进制 + SSE 进度）。
   * 相关实现：
   *   - src/routes/media.ts：`GET /calculate/waveform/:id/:hash`（有缓存 200 / 未就绪 202 not_ready /
   *     track 不存在 404）与 `GET /calculate/waveform/stream_notify/:id/:hash`（text/event-stream 进度）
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
   * loudnorm_version_2 —— loudnorm 新接口：状态查询 / 发起 / SSE 进度（对标 transcode）。
   * 相关实现：
   *   - src/routes/media-process.ts：`GET /calculate/loudnorm/status/:id/:hash`（查状态）、
   *     `POST /calculate/loudnorm/start/:id/:hash`（发起，立即返回、幂等）、
   *     `GET /calculate/loudnorm/stream_notify/:id/:hash`（SSE，只订阅不发起）；startLoudnormTask
   *   - src/filesystem/audioProcessor.ts：calculateLUFSReadOnly（ebur128 只读统计，可选 onProgress）
   * 注意：旧的 `GET /calculate/loudnorm/:id/:hash` 保持原阻塞行为（无 version 参数），与新接口共用同一 loudnormRegistry 去重。
   */
  'loudnorm_version_2',

  /**
   * transcode_version_2 —— transcode 新接口：状态查询 / 发起 / SSE 进度。
   * 相关实现：
   *   - src/routes/media-process.ts：`GET /transcode/status/:id/:index`、`POST /transcode/start/:id/:index`
   *     （立即返回、幂等）、`GET /transcode/stream_notify/:id/:index`（SSE）；startTranscodeTask
   *   - 底层 doTranscodeOrReadFromCache、通用 TaskRegistry 与任务状态都在 src/routes/media-process.ts；旧的 `/transcode`、`/pre-transcode` 改用同一 registry，行为不变
   */
  'transcode_version_2',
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
