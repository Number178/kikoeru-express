// 自定义作品(CC)入库时 original_work_id 一直写 0，而 t_work.original_work_id 的约定是
// 「没有原始作品时指向自身」(见 schema.ts)。0 会让所有自定义作品落进同一个关联分组：
//   - staticMetadata 的 relatedWorks 把它们互相列为多语言版本；
//   - advanceSearch 按 original_work_id 扩展搜索结果，命中任意一个 CC 作品就会把全部 CC 作品带出来。
// 这里回填历史数据，把 0 / NULL 的 original_work_id 改成作品自身的 id。
exports.up = async function (knex) {
  await knex.raw(
    'UPDATE t_work SET original_work_id = id WHERE original_work_id IS NULL OR original_work_id = 0;',
  );
};

exports.down = async function () {
  // 数据修复类迁移：0 本身就是错误数据，无法/不应回滚；保留回填后的结果。
};
