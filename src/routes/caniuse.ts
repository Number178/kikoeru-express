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
 * 新增能力时把它加进 SUPPORTED_CAPABILITIES，并确保对应接口确实可用。
 */
const SUPPORTED_CAPABILITIES = new Set(['waveform', 'total_duration_order', 'loudnorm_version_2']);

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
