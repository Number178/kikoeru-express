const path = require('path')
const { config } = require('../config')

const sqlite_type = config.sqliteType || "sqlite3" // 高性能sqlite3
console.warn("using sqlite type: ", sqlite_type)
config.sqliteType = sqlite_type; // 写回config全局对象

let connection = null; // 数据库连接参数
let dbSqlImpl = null; // 数据库专用sql替换，解决部分sql指令在sqlite和mysql中不一致的问题，根据config中配置的数据库类型选择
if (sqlite_type.includes("sqlite3")) {
  connection = { // 连接参数
    filename: path.join(config.databaseFolderDir, 'db.sqlite3'),
  };

  // sqlite 专用 sql 指令
  dbSqlImpl = {
    insertOrIgnore: "insert or ignore",
    jsonArrayAgg: "json_group_array",
  };
} else if (sqlite_type.includes("mysql")) {
  connection = config.mysqlConnection;
  console.log("mysql connect = ", connection);

  // mysql 专用 sql 指令
  dbSqlImpl = {
    insertOrIgnore: "insert ignore",
    jsonArrayAgg: "JSON_ARRAYAGG",
  };
}

export const development = {
    client: sqlite_type, // 数据库类型
    useNullAsDefault: true,
    connection,
    acquireConnectionTimeout: 40000, // 连接计时器
    pool: {
      afterCreate: (conn, done) => {
        if (sqlite_type === 'sqlite3') {
          conn.run('PRAGMA foreign_keys = ON;', function (err) {
            if (err) {
              done(err, conn);
            } else {
              conn.run(`PRAGMA busy_timeout = ${config.dbBusyTimeout};`, function (err) {
                done(err, conn);
              });
            }
          });
        } else if (sqlite_type === 'better-sqlite3') {
          // console.log("better-sqlite3 conn = ", conn)
          try {
            conn.pragma('foreign_keys = ON')
            conn.pragma(`busy_timeout = ${config.dbBusyTimeout}`)
          } catch (err) {
            done(err, conn)
            return
          }
          done(null, conn)
        } else {
          // console.log("after create", conn);
          done(null, conn);
        }
      }
    }
  };

// For migration only. Foreign keys are disabled (SQLite default)
export const upgrade = {
    client: sqlite_type,
    connection: connection,
    migrations: {
      tableName: 'knex_migrations'
    }
  };

export const testConfig = {
    client: sqlite_type,
    connection: {
      filename: path.join(__dirname, '../test/db-test.sqlite3'),
    },
    useNullAsDefault: true,
    migrations: {
      tableName: 'knex_migrations'
    }
  };

export { dbSqlImpl };

export {};
