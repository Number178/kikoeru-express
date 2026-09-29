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
 *   -> { "apiName": "waveform", "supported": true }
 *
 * 大小写不敏感；不认识的 apiName 返回 supported:false（不是错误）。
 * 新增能力时把它加进 SUPPORTED_CAPABILITIES，并确保对应接口确实可用。
 */
const SUPPORTED_CAPABILITIES = new Set(['waveform']);

router.get('/',
  query('apiName').isString(),
  (req, res) => {
    if (!isValidRequest(req, res)) return;
    const apiName = String(req.query.apiName === undefined ? '' : req.query.apiName).trim();
    res.send({
      apiName,
      supported: SUPPORTED_CAPABILITIES.has(apiName.toLowerCase()),
    });
  }
);

export default router;
