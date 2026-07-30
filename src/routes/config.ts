import _ from 'lodash';
import express from 'express';
const router = express.Router();
import { config, setNewConfigValue, getSharedConfig } from '../config';

const filterConfig = (_config: unknown, option = 'read') => {
  const currentConfig = config;
  const configClone = _.cloneDeep(_config) as Record<string, unknown>;
  delete configClone.md5secret;
  delete configClone.jwtsecret;
  if (option === 'write') {
    delete configClone.production;
    if (process.env.NODE_ENV === 'production' || currentConfig.production) {
      delete configClone.auth;
    }
  }
  return configClone;
};

// 修改配置文件
router.put('/admin', (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  if (!config.auth || req.user.name === 'admin') {
    try {
      // Note: setNewConfigValue uses Object.assign to merge new configs
      setNewConfigValue(filterConfig(req.body.config, 'write'));
      res.send({ message: '保存成功.' });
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