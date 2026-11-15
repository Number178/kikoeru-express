import express, { Express } from 'express';
import { param } from 'express-validator';
import { isValidRequest } from './utils/validate';
import { customWorkMetadata } from '../database/db';
import os from 'os';
import fs from 'fs';

import multer from 'multer';
import { getCoverPath } from '../filesystem/utils';
import { idNumberToCode } from '../filesystem/idConverter';
import { newScrapeWorkMetadataFromDLsite } from '../scraper/dlsite-new';

const router = express.Router();
const upload = multer({ dest: os.tmpdir() });

router.post('/work/:id',
  param('id').isInt(),
  async function (req: express.Request, res: express.Response) {
    if (!isValidRequest(req, res)) return;

    const work_id = parseInt(req.params.id);
    console.log("edit meta body: ", req.body);

    try {
      await customWorkMetadata(work_id, req.body);
      res.send({ success: true });
    } catch(err) {
      console.error(err);
      res.status(500).send({ error: "修改作品meta失败：" + err.message });
    }
  }
);

// 只拉取 DLsite 最新元数据供编辑页预览，不写数据库
router.get('/work/:id/dlsite',
  param('id').isInt(),
  async function (req: express.Request, res: express.Response) {
    if (!isValidRequest(req, res)) return;

    const work_id = parseInt(req.params.id);
    try {
      const raw = await newScrapeWorkMetadataFromDLsite(work_id);
      res.send({
        id: work_id,
        code: idNumberToCode(work_id),
        title: raw.title || '',
        circle: raw.circle || null,
        tags: raw.tags || [],
        vas: raw.vas || [],
        release: raw.release || '',
        nsfw: Boolean(raw.nsfw),
        dl_count: Number(raw.dl_count) || 0,
        price: Number(raw.price) || 0,
        review_count: Number(raw.review_count) || 0,
        rate_count: Number(raw.rate_count) || 0,
        rate_average_2dp: Number(raw.rate_average_2dp) || 0,
        rate_count_detail: raw.rate_count_detail || [],
        rank: raw.rank || null,
        original_work_id: raw.original_work_id ?? null,
        translation_lang: raw.translation_lang ?? null,
        fetchedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: '拉取 DLsite 元数据失败：' + err.message });
    }
  }
);

// 更新作品封面，需要作品的id，和image图像的base64编码
router.post('/img/:id',
  param('id').isInt(),
  upload.single('file'),
  async (req: express.Request & { file?: Express.Multer.File }, res) => {
    if(!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const imgFile = req.file;
    const coverType = req.body.type;

    if (imgFile.mimetype != "image/jpeg") {
      res.status(500).send({success: false, message: "图像文件非jpeg，无法保存自定义封面，目前只支持jpeg格式的封面"});
      return;
    }

    const type = coverType || 'main'; // 'main', 'sam', '240x240', '360x360'

    const origin_cover_path = getCoverPath(work_id, type, false);
    const using_cover_path = getCoverPath(work_id, type, true);

    if (!fs.existsSync(origin_cover_path) && fs.existsSync(using_cover_path)) {
      // 如果原始文件还不存在，说明用户还没有更新过作品封面，这里要复制一份，方便回退到原始封面
      fs.copyFileSync(using_cover_path, origin_cover_path);
    }
    fs.copyFileSync(imgFile.path, using_cover_path);
    console.log("work edit img: ", work_id, coverType, imgFile);
    res.send({success: true});
  }
);

// 恢复原始作品封面
router.post('/recover/img/:id',
  param('id').isInt(),
  upload.single('file'),
  async (req: express.Request, res: express.Response) => {
    if(!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const coverType = req.body.type;

    const type = coverType || 'main'; // 'main', 'sam', '240x240', '360x360'

    const origin_cover_path = getCoverPath(work_id, type, false);
    const using_cover_path = getCoverPath(work_id, type, true);

    if (fs.existsSync(origin_cover_path)) {
      fs.copyFileSync(origin_cover_path, using_cover_path);
      fs.unlinkSync(origin_cover_path);
      res.send({success: true});
    } else {
      res.send({success: false, message: "origin cover not exists"});
    }
  }
);

export default router;
