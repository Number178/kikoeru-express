import express from 'express';
const router = express.Router();
import { query, body } from 'express-validator';
import { config } from '../config';
import { getPlayHistroy, updatePlayHistroy, deletePlayHistroy } from '../database/db';
import normalize from './utils/normalize';
import { isValidRequest } from './utils/validate';

const PAGE_SIZE = config.pageSize || 12;

router.get('/',
  query('page').optional({nullable: true}).isInt(),
  query('sort').optional({nullable: true}).isIn(['desc', 'asc']),
   
  async (req: express.Request & { user?: { name: string, group: string } }, res) => {
    if(!isValidRequest(req, res)) return;

    const currentPage = parseInt(req.query.page as string) || 1;
    const sort = req.query.sort as string || 'desc';
    const offset = (currentPage - 1) * PAGE_SIZE;
    const username = config.auth ? req.user.name : 'admin';

    try {
      const {works, totalCount} = await getPlayHistroy({
        username: username,
        limit: PAGE_SIZE,
        offset: offset,
        sortOption: sort,
      });
      // console.log(`works = ${works}, totalCount = ${totalCount[0]['count']}`)

      normalize(works, {dateOnly: true});

      res.send({
        works,
        pagination: {
          currentPage,
          pageSize: PAGE_SIZE,
          totalCount,
        }
      });
    } catch(err) {
      res.status(500).send({error: '查询过程中出错'});
      console.error(err);
    }
});

// 更新播放状态
router.put('/',
  body('work_id').isInt(),
  body('state').isObject(),
   
  (req: express.Request & { user?: { name: string, group: string } }, res) => {
    if(!isValidRequest(req, res)) return;

    let username = config.auth ? req.user.name : 'admin';

    // console.log('update historoy =', username, req.body.work_id, req.body.state)
    // console.log(`config.auth = ${config.auth}`)
    
    updatePlayHistroy(username, Number(req.body.work_id), JSON.stringify(req.body.state))
        .then(() => {
          res.send({ message: '更新历史成功' });
        }).catch((err) =>{
          res.status(500).send({ error: '更新播放历史失败，服务器错误' });
          console.error(err);
        });
});

// 删除播放历史，适用于当前场景下，某些文件被删除后，作品只有一个文件，无法播放正确文件的bug
router.delete('/',
  body('work_id').isInt(),
  async (req: express.Request & { user?: { name: string, group: string } }, res, next) => {
    if(!isValidRequest(req, res)) return;

    let username = config.auth ? req.user.name : 'admin';
    try {
      await deletePlayHistroy(username, req.body.work_id);
      res.send({message: '删除历史记录成功'});
    } catch (err) {
      console.error(err);
      next(err);
    }
});

export default router;
