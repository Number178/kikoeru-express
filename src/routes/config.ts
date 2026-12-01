import _ from 'lodash';
import express from 'express';
const router = express.Router();
import { config, setNewConfigValue, getSharedConfig, CREDENTIAL_PLACEHOLDER } from '../config';
import { getWritebackConfig, hashWritebackKey, validWritebackKey } from '../auth/kikoetaWriteback';
import { resolveTagName } from '../scraper/dlsite-tag-map';
import { knex } from '../database/db';
import { initProviders } from '../filesystem/backend/registry';

/** 管理后台展示的回写开关状态（不返回密钥 hash） */
function getWritebackStatus() {
  const { enabled, keyHash, authMode } = getWritebackConfig(config);
  return {
    enabled,
    hasKey: Boolean(keyHash),
    // 未开启用户验证时回写固定使用密钥，管理端按真实生效方式展示
    authMode: config.auth ? authMode : 'account_and_key',
  };
}

const filterConfig = (_config: unknown, option = 'read') => {
  const currentConfig = config;
  const configClone = _.cloneDeep(_config) as Record<string, unknown>;
  delete configClone.md5secret;
  delete configClone.jwtsecret;
  // 回写密钥只以 hasKey 的形式回给前端，永远不会带出 hash
  delete configClone.kikoetaWritebackEnabled;
  delete configClone.kikoetaWritebackAuth;
  delete configClone.kikoetaWritebackKeyHash;

  // 媒体库凭据脱敏（读取时）
  const cloneRootFolders = configClone.rootFolders as Array<Record<string, unknown>> | undefined;
  if (option === 'read' && Array.isArray(cloneRootFolders)) {
    for (const rf of cloneRootFolders) {
      if (rf && typeof rf === 'object' && rf.password) {
        rf.password = CREDENTIAL_PLACEHOLDER;
      }
    }
  }
  if (option === 'write') {
    delete configClone.production;
    if (process.env.NODE_ENV === 'production' || currentConfig.production) {
      delete configClone.auth;
    }
  }
  return configClone;
};

/**
 * 根据 tagLanguage 重命名 t_tag 表中的标签名。
 * tag id 来自 DLsite 服务器（全球统一），通过 dlsiteTagMap 映射到目标语言名称。
 * @returns 更新的标签数量
 */
async function renameTagsToLanguage(tagLanguage: string): Promise<number> {
  const tags = await knex('t_tag').select('id', 'name');
  let updated = 0;
  for (const tag of tags) {
    const newName = resolveTagName(tag.id, tagLanguage);
    if (newName && newName !== tag.name) {
      await knex('t_tag').where({ id: tag.id }).update({ name: newName });
      updated += 1;
    }
  }
  return updated;
}

/**
 * 处理管理后台提交的回写设置：
 *  - key 为空表示沿用已有密钥；
 *  - 站点未开启用户验证时没有账号可校验，强制使用密钥验证（authMode 固定为 account_and_key）；
 *  - 开启回写时必须满足生效验证方式对密钥的要求。
 * @returns 校验失败时返回 HTTP 状态码与提示，成功时返回 null
 */
function applyWritebackSettings(input: unknown, target: Record<string, unknown>): { status: number; error: string } | null {
  const body = (input || {}) as { enabled?: unknown; authMode?: unknown; key?: unknown };
  const current = getWritebackConfig(config);
  // 同一次保存可能同时修改 config.auth，按保存后的生效值判断
  const effectiveAuth = typeof target.auth === 'boolean' ? target.auth : config.auth;
  const key = body.key === undefined || body.key === null ? '' : body.key;
  let authMode = body.authMode === undefined || body.authMode === null
    ? (validWritebackKey(key) ? 'account_and_key' : current.authMode)
    : body.authMode;

  if (typeof body.enabled !== 'boolean') return { status: 400, error: '请选择是否开启歌词回写。' };
  if (authMode !== 'account' && authMode !== 'account_and_key') {
    return { status: 400, error: '请选择有效的回写验证方式。' };
  }
  if (key !== '' && !validWritebackKey(key)) {
    return { status: 400, error: '写回密钥必须是 16 位英文字母或数字。' };
  }

  // 站点未开启用户验证时没有账号可校验，不允许退化为「仅账号」或无条件放行
  if (!effectiveAuth) authMode = 'account_and_key';

  const keyHash = key ? hashWritebackKey(key) : current.keyHash;
  target.kikoetaWritebackEnabled = body.enabled;
  target.kikoetaWritebackAuth = authMode;
  target.kikoetaWritebackKeyHash = keyHash;

  if (body.enabled && authMode === 'account_and_key' && !keyHash) {
    return {
      status: 400,
      error: effectiveAuth
        ? '请设置 16 位写回密钥，或关闭密钥验证。'
        : '站点未开启用户验证，必须设置 16 位写回密钥。',
    };
  }
  return null;
}

// 修改配置文件
router.put('/admin', async (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  if (!config.auth || req.user.name === 'admin') {
    try {
      const newConfigValues = filterConfig(req.body.config, 'write') as Record<string, unknown>;
      const oldTagLanguage = config.tagLanguage;
      const newTagLanguage = newConfigValues.tagLanguage as string | undefined;

      if (Object.prototype.hasOwnProperty.call(req.body || {}, 'kikoetaWriteback')) {
        const invalid = applyWritebackSettings(req.body.kikoetaWriteback, newConfigValues);
        if (invalid) {
          res.status(invalid.status).send({ error: invalid.error });
          return;
        }
      }

      // Note: setNewConfigValue uses Object.assign to merge new configs
      setNewConfigValue(newConfigValues);

      // 媒体库增删改后必须重建 provider 注册表，否则主进程会找不到新配置的媒体库
      await initProviders();

      // tagLanguage 变化时，同步更新 t_tag 表中的标签名
      if (newTagLanguage && newTagLanguage !== oldTagLanguage) {
        const updated = await renameTagsToLanguage(newTagLanguage);
        res.send({ message: `保存成功，已根据 tagLanguage=${newTagLanguage} 更新 ${updated} 个标签名称.`, kikoetaWriteback: getWritebackStatus() });
      } else {
        res.send({ message: '保存成功.', kikoetaWriteback: getWritebackStatus() });
      }
    } catch(err) {
      next(err);
    }
  } else {
    res.status(403).send({ error: '只有 admin 账号能修改配置文件.' });
  }
});

// 强制按当前 config.tagLanguage 刷新 t_tag 表中的标签名
// 用于修复历史数据中标签名异常的情况
router.post('/admin/refresh-tags', async (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  if (!config.auth || req.user.name === 'admin') {
    try {
      const updated = await renameTagsToLanguage(config.tagLanguage);
      res.send({ message: `已根据 tagLanguage=${config.tagLanguage} 刷新 ${updated} 个标签名称.` });
    } catch(err) {
      next(err);
    }
  } else {
    res.status(403).send({ error: '只有 admin 账号能修改配置文件.' });
  }
});

// 获取配置文件
router.get('/admin', (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  if (!config.auth || req.user.name === 'admin') {
    try {
      res.send({ config: filterConfig(config, 'read'), kikoetaWriteback: getWritebackStatus() });
    } catch(err) {
      next(err);
    }
  } else {
    res.status(403).send({ error: '只有 admin 账号能读取管理配置文件.' });
  }
});

router.get('/shared', (req: express.Request, res: express.Response, next: express.NextFunction) => {
  try {
    res.send({ sharedConfig: getSharedConfig() });
  } catch(err) {
    next(err);
  }
});

export = router;