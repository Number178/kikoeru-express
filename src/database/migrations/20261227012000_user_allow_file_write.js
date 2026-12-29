/**
 * 为 t_user 增加作品文件写入权限开关 allow_file_write：
 * - 已有老库用户（含非 admin）在本次新增列时统一回填为 true，避免升级后产生 breaking change；
 * - 后续新增用户由应用层控制：administrator 默认 true，其他用户（user / guest）默认 false。
 */
exports.up = async function (knex) {
  const hasColumn = await knex.schema.hasColumn('t_user', 'allow_file_write');
  if (!hasColumn) {
    await knex.schema.alterTable('t_user', (table) => {
      table.boolean('allow_file_write').notNullable().defaultTo(false);
    });
    await knex('t_user').update({ allow_file_write: true });
  }
};

exports.down = async function (knex) {
  const hasColumn = await knex.schema.hasColumn('t_user', 'allow_file_write');
  if (hasColumn) {
    await knex.schema.alterTable('t_user', (table) => {
      table.dropColumn('allow_file_write');
    });
  }
};
