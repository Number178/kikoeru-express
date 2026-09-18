// 来自knex-migrate，用于解决knex migratio API和knex-migrate在Windows上打包后
// 仍然使用绝对路径导致找不到文件的问题
// 注意：必须以 CommonJS 方式导出（module.exports = class），
// @umonaca/umzug 的 _initStorage 需要直接拿到构造函数，而不是 { default: class }

import { get } from 'lodash';
import type { Knex } from 'knex';

function tableDoesNotExist(err: { code?: string, message: string }, table: string): boolean {
  return (
    err.code === 'ER_NO_SUCH_TABLE' ||
    new RegExp(`relation "${table}" does not exist`).test(err.message) ||
    new RegExp(`no such table: ${table}`).test(err.message)
  );
}

interface StorageOptions {
  connection: Knex;
}

class KnexStorage {
  knex: Knex;
  tableName: string;
  currentBatch?: number;

  constructor(options: StorageOptions) {
    this.knex = options.connection;
    this.tableName = get(this.knex, 'client.config.migrations.tableName', 'knex_migrations');
    if (!this.knex) {
      throw new Error("The option 'options.storageOptions.connection' is required.");
    }
  }

  ensureTable() {
    return this.knex(this.tableName)
      .count('id')
      .catch((err: { code?: string, message: string }) => {
        if (tableDoesNotExist(err, this.tableName)) {
          return this.knex.schema.createTable(this.tableName, (table) => {
            table.increments();
            table.string('name');
            table.integer('batch');
            table.dateTime('migration_time');
          });
        }

        throw err;
      });
  }

  async logMigration(migrationName: string) {
    if (typeof this.currentBatch === 'undefined') {
      this.currentBatch = await this.getCurrentBatch();
    }

    const currentBatch = this.currentBatch;

    return this.knex(this.tableName).insert({
      name: migrationName,
      batch: currentBatch + 1,
      migration_time: new Date(),
    });
  }

  unlogMigration(migrationName: string) {
    return this.knex(this.tableName)
      .where('name', migrationName)
      .del();
  }

  migrations() {
    return this.knex(this.tableName)
      .select()
      .orderBy('id', 'asc');
  }

  executed() {
    return this.knex(this.tableName)
      .orderBy('id', 'asc')
      .pluck('name')
      .catch((err: { code?: string, message: string }): string[] => {
        if (tableDoesNotExist(err, this.tableName)) {
          return [];
        }

        throw err;
      });
  }

  getCurrentBatch() {
    return this.knex(this.tableName)
      .max('batch as max_batch')
      .then((obj: Array<{ max_batch: number | null }>) => obj[0].max_batch || 0);
  }
}

export = KnexStorage;
