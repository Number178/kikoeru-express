import _ from 'lodash';
import express from 'express';
const router = express.Router();
import { config, setNewConfigValue, getSharedConfig, CREDENTIAL_PLACEHOLDER } from '../config';
import { resolveTagName } from '../scraper/dlsite-tag-map';
import { knex } from '../database/db';
import { initProviders } from '../filesystem/backend/registry';

const filterConfig = (_config: unknown, option = 'read') => {
  const currentConfig = config;
  const configClone = _.cloneDeep(_config) as Record<string, unknown>;
  delete configClone.md5secret;
  delete configClone.jwtsecret;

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

// 修改配置文件
router.put('/admin', async (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  if (!config.auth || req.user.name === 'admin') {
    try {
      const newConfigValues = filterConfig(req.body.config, 'write') as Record<string, unknown>;
      const oldTagLanguage = config.tagLanguage;
      const newTagLanguage = newConfigValues.tagLanguage as string | undefined;

      // Note: setNewConfigValue uses Object.assign to merge new configs
      setNewConfigValue(newConfigValues);

      // 媒体库增删改后必须重建 provider 注册表，否则主进程会找不到新配置的媒体库
      await initProviders();

      // tagLanguage 变化时，同步更新 t_tag 表中的标签名
      if (newTagLanguage && newTagLanguage !== oldTagLanguage) {
        const updated = await renameTagsToLanguage(newTagLanguage);
        res.send({ message: `保存成功，已根据 tagLanguage=${newTagLanguage} 更新 ${updated} 个标签名称.` });
      } else {
        res.send({ message: '保存成功.' });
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
      res.send({ config: filterConfig(config, 'read') });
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