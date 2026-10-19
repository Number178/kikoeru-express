/**
 * 播放列表：作品级多对多集合（不保存 track 信息）。
 *
 * - t_playlist：每用户私有列表；name_key 做 trim + NFC + 小写后的重名唯一约束。
 * - r_playlist_work：列表与 t_work 的多对多关系，position 用于手动排序。
 *
 * 同一份结构同时存在于 src/database/schema.ts（全新库）与本迁移（已有库）。
 */
exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('t_playlist'))) {
    await knex.schema.createTable('t_playlist', (table) => {
      table.increments();
      table.string('user_name').notNullable();
      table.string('name', 64).notNullable();
      table.string('name_key', 128).notNullable();
      table.text('description');
      table.string('cover_file');
      table.timestamps(true, true);
      table.foreign('user_name').references('name').inTable('t_user').onDelete('CASCADE');
      table.unique(['user_name', 'name_key'], 't_playlist_user_name_key');
      table.index(['user_name', 'updated_at'], 't_playlist_user_updated');
    });
  }

  if (!(await knex.schema.hasTable('r_playlist_work'))) {
    await knex.schema.createTable('r_playlist_work', (table) => {
      table.integer('playlist_id').unsigned().notNullable();
      table.bigInteger('work_id').unsigned().notNullable();
      table.integer('position').notNullable().defaultTo(0);
      table.timestamp('added_at').notNullable().defaultTo(knex.fn.now());
      table.primary(['playlist_id', 'work_id']);
      table.foreign('playlist_id').references('id').inTable('t_playlist').onDelete('CASCADE');
      table.foreign('work_id').references('id').inTable('t_work').onDelete('CASCADE');
      table.index(['playlist_id', 'position'], 'r_playlist_work_pos');
      table.index(['work_id'], 'r_playlist_work_work');
    });
  }
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('r_playlist_work');
  await knex.schema.dropTableIfExists('t_playlist');
};
