/**
 * 为 t_user 增加作品文件写入权限开关 allow_file_write：
 * - administrator 用户默认允许写入（true），可自行关闭；
 * - 其他用户（user / guest）默认拒绝写入（false），可自行开启。
 */
exports.up = async function (knex) {
  const hasColumn = await knex.schema.hasColumn('t_user', 'allow_file_write');
  if (!hasColumn) {
    await knex.schema.alterTable('t_user', (table) => {
      table.boolean('allow_file_write').notNullable().defaultTo(false);
    });
  }
  await knex('t_user').where('group', '=', 'administrator').update({ allow_file_write: true });
};

exports.down = async function (knex) {
  const hasColumn = await knex.schema.hasColumn('t_user', 'allow_file_write');
  if (hasColumn) {
    await knex.schema.alterTable('t_user', (table) => {
      table.dropColumn('allow_file_write');
    });
  }
};
