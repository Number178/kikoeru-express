/**
 * 最旧的基础 schema（复刻自 2021-01-06 commit 2dc6fb1 的 database/schema.js，
 * 即 knex-migrate 引入之前的状态）。仅测试用，不要在生产代码里引用。
 *
 * 本仓库的迁移是增量脚本，假设旧版本已用当时的 schema 建好基础表；
 * 这里复刻该基础结构，让 test/e2e/migrations-apply.test.ts 能从最旧状态
 * 完整跑一遍 knexMigrate('up')，验证迁移链确实可用。
 */
import type { Knex } from 'knex';

export function createLegacySchema(knex: Knex): Promise<unknown> {
  return knex.schema
    .createTable('t_circle', (table) => {
      table.increments(); // 社团 id
      table.string('name').notNullable(); // 社团名称
    })
    .createTable('t_work', (table) => {
      table.increments(); // 音声 id
      table.string('root_folder').notNullable(); // 根文件夹别名
      table.string('dir').notNullable(); // 相对存储路径
      table.string('title').notNullable(); // 音声名称
      table.integer('circle_id').notNullable(); // 社团 id
      table.boolean('nsfw').notNullable();
      table.string('release').notNullable(); // 贩卖日 (YYYY-MM-DD)
      table.integer('dl_count').notNullable(); // 售出数
      table.integer('price').notNullable(); // 价格
      table.integer('review_count').notNullable(); // 评论数量
      table.integer('rate_count').notNullable(); // 评价数量
      table.float('rate_average_2dp').notNullable(); // 平均评价
      table.text('rate_count_detail').notNullable(); // 评价分布明细
      table.text('rank'); // 历史销售业绩
      table.foreign('circle_id').references('id').inTable('t_circle');
      table.index(['circle_id', 'release', 'dl_count', 'review_count', 'price', 'rate_average_2dp']);
    })
    .createTable('t_tag', (table) => {
      table.increments(); // 标签 id
      table.string('name').notNullable(); // 标签名称
    })
    .createTable('t_va', (table) => {
      table.increments(); // 声优 id
      table.string('name').notNullable(); // 声优名称
    })
    .createTable('r_tag_work', (table) => {
      table.integer('tag_id');
      table.integer('work_id');
      table.foreign('tag_id').references('id').inTable('t_tag');
      table.foreign('work_id').references('id').inTable('t_work');
      table.primary(['tag_id', 'work_id']);
    })
    .createTable('r_va_work', (table) => {
      table.integer('va_id');
      table.integer('work_id');
      table.foreign('va_id').references('id').inTable('t_va');
      table.foreign('work_id').references('id').inTable('t_work');
      table.primary(['va_id', 'work_id']);
    })
    .createTable('t_user', (table) => {
      table.string('name').notNullable();
      table.string('password').notNullable();
      table.string('group').notNullable(); // USER / ADMIN / GUEST
      table.primary(['name']);
    })
    .createTable('t_favorite', (table) => {
      table.string('user_name').notNullable();
      table.string('name').notNullable();
      table.text('works').notNullable();
      table.foreign('user_name').references('name').inTable('t_user');
      table.primary(['user_name', 'name']);
    })
    .createTable('t_review', (table) => {
      table.string('user_name').notNullable();
      table.string('work_id').notNullable();
      table.integer('rating'); // 用户评分 1-5
      table.string('review_text'); // 用户评价文字
      table.timestamps(); // created_at, updated_at
      table.foreign('user_name').references('name').inTable('t_user');
      table.foreign('work_id').references('id').inTable('t_work');
      table.primary(['user_name', 'work_id']);
    });
}
