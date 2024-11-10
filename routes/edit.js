const express = require('express');
const { param } = require('express-validator');
const router = express.Router();
const { isValidRequest } = require('./utils/validate');
const { customWorkMetadata } = require('../database/db');

router.post('/work/:id',
  param('id').isInt(),
  async function (req, res) {
    if (!isValidRequest(req, res)) return;

    const work_id = parseInt(req.params.id);
    console.log("edit meta body: ", req.body);

    try {
      await customWorkMetadata(work_id, req.body);
      res.send({ success: true });
    } catch(err) {
      console.error(err);
      res.status(500).send({ error: "修改作品meta失败：" + err.message })
    }
  }
)

module.exports = router;