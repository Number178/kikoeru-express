import path from 'path';
import { config } from '../config';
import { AnyFunction } from '../utils/types';

type DatabaseConnection = { // sqlite3
    filename: string;
  } | { // mysql
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
  };

const sqlite_type = config.sqliteType || "sqlite3"; // 高性能sqlite3
console.warn("using sqlite type: ", sqlite_type);
config.sqliteType = sqlite_type; // 写回config全局对象

// 数据库连接参数
let connection: DatabaseConnection = {
  filename: path.join(config.databaseFolderDir, 'db.sqlite3'),
}; 

// 数据库专用sql替换，解决部分sql指令在sqlite和mysql中不一致的问题，根据config中配置的数据库类型选择
export let dbSpecifiedFunctionName = {
  insertOrIgnore: "insert or ignore",
  jsonArrayAgg: "json_group_array",
};

// 按需切换成mysql
if (sqlite_type.includes("mysql")) {
  connection = config.mysqlConnection;
  console.log("mysql connect = ", connection);
  // mysql 专用 sql 指令
  dbSpecifiedFunctionName = {
    insertOrIgnore: "insert ignore",
    jsonArrayAgg: "JSON_ARRAYAGG",
  };
}

export interface KnexConnectionConfig {
  migrations?: {
    tableName: string;
  },
  client: 'sqlite3' | 'better-sqlite3' | 'mysql';
  useNullAsDefault?: boolean;
  connection: { // sqlite3
    filename: string;
  } | { // mysql
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
  },
  acquireConnectionTimeout?: number;
  pool: {
    afterCreate?: AnyFunction;
    min?: number;
    max?: number;
    idleTimeoutMillis?: number;
  };
}
export const knexConnections: Record<string, KnexConnectionConfig> = {
  development: {
    client: sqlite_type, // 数据库类型
    useNullAsDefault: true,
    connection,
    acquireConnectionTimeout: 40000, // 连接计时器
    pool: {
      afterCreate: (conn, done) => {
        if (sqlite_type === 'sqlite3') {
          conn.run('PRAGMA foreign_keys = ON;', function (err: Error | null) {
            if (err) {
              done(err, conn);
            } else {
              conn.run(`PRAGMA busy_timeout = ${config.dbBusyTimeout};`, function (err: Error | null) {
                done(err, conn);
              });
            }
          });
        } else if (sqlite_type === 'better-sqlite3') {
          // console.log("better-sqlite3 conn = ", conn)
          try {
            conn.pragma('foreign_keys = ON');
            conn.pragma(`busy_timeout = ${config.dbBusyTimeout}`);
          } catch (err) {
            done(err, conn);
            return;
          }
          done(null, conn);
        } else {
          // console.log("after create", conn);
          done(null, conn);
        }
      }
    }
  },

  // For migration only. Foreign keys are disabled (SQLite default)
  upgrade: {
    client: sqlite_type,
    connection: connection,
    migrations: {
      tableName: 'knex_migrations'
    },
    pool: {},
  },

  testConfig: {
    client: sqlite_type,
    connection: {
      filename: path.join(__dirname, '../test/db-test.sqlite3'),
    },
    useNullAsDefault: true,
    migrations: {
      tableName: 'knex_migrations'
    },
    pool: {},
  },
};

// 兼容第三方 knex-migrate CLI（alpha 版直接顶层导出各 env 配置 + dbSqlImpl）
// 供 npx knex-migrate list/up/down/generate 使用：CLI 按 config[env] 取标准 knex 配置
Object.assign(module.exports, knexConnections);
module.exports.dbSqlImpl = dbSpecifiedFunctionName;