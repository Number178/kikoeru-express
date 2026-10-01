import express from 'express';
const router = express.Router();
import { check, validationResult } from 'express-validator';
import { md5 } from '../auth/utils';
import { config } from '../config';
import { createUser, updateUserPassword, deleteUser, knex } from '../database/db';


// 创建一个新用户 (只有 admin 账号拥有权限)
router.post('/user', [
  check('name')
    .isLength({ min: 5 })
    .withMessage('用户名长度至少为 5'),
  check('password')
    .isLength({ min: 5 })
    .withMessage('密码长度至少为 5'),
  check('group')
    .custom(value => {
      if (value !== 'user' && value !== 'guest') {
        throw new Error(`用户组名称必须为 ['user', 'guest'] 的一个.`);
      }
      return true;
    })
], (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  // Finds the validation errors in this request and wraps them in an object with handy functions
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(422).send({ errors: errors.array() });
  }

  const user = {
    name: req.body.name,
    password: req.body.password,
    group: req.body.group
  };

  if (!config.auth || req.user.name === 'admin') {
    createUser({
      name: user.name,
      password: md5(user.password),
      group: user.group
    })
      .then(() => res.send({ message: `用户 ${user.name} 创建成功.` }))
      .catch((err) => {
        if (err.message.indexOf('已存在') !== -1) {
          res.status(403).send({ error: err.message });
        } else {
          next(err);
        }
      });
  } else {
    res.status(403).send({ error: '只有 admin 账号能创建新用户.' });
  }
});

// 更新用户密码
router.put('/user', [
  check('name')
    .isLength({ min: 5 })
    .withMessage('用户名长度至少为 5'),
  check('newPassword')
    .isLength({ min: 5 })
    .withMessage('密码长度至少为 5')
], (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  // Finds the validation errors in this request and wraps them in an object with handy functions
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(422).json({errors: errors.array()});
  }

  const user = {
    name: req.body.name
  };
  const newPassword = md5(req.body.newPassword);

  if (!config.auth || req.user.name === 'admin' || req.user.name === user.name) {
    updateUserPassword(user, newPassword)
      .then(() => res.send({ message: '密码修改成功.' }))
      .catch((err) => {
        if (err.message.indexOf('用户名错误.') !== -1) {
          res.status(403).send({ error: '用户名错误.' });
        } else {
          next(err);
        }
      });
  } else {
    res.status(403).send({ error: '只能修改自己账号的密码.' });
  }
});

// 删除用户 (仅 admin 账号拥有权限)
router.delete('/user', (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  const users = req.body.users;

  if (!config.auth || req.user.name === 'admin') {
    if (!users.find((user: { name: string }) => user.name === 'admin')) {
      deleteUser(users)
        .then(() => {
          res.send({ message: '删除成功.' });  
        })
        .catch((err) => {
          next(err);
        });
    } else {
      res.status(403).send({ error: '不能删除内置的管理员账号.' });
    }
  } else {
    res.status(403).send({ error: '只有 admin 账号能删除用户.' });
  }
});

// 获取所有用户
router.get('/users', (req: express.Request & { user?: { name: string, group: string } }, res: express.Response, next: express.NextFunction) => {
  if (!config.auth || req.user.name === 'admin') {
    knex('t_user')
    .select('name', 'group')
    .then((users) => {
      res.send({ users });
    })
    .catch((err) => {
      next(err);
    });
  } else {
    res.status(403).send({ error: '只有 admin 账号能浏览用户.' });
  }
});

export default router;
