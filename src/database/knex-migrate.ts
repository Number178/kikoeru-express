// 来自knex-migrate，用于解决knex migratio API和knex-migrate在Windows上打包后
// 仍然使用绝对路径导致找不到文件的问题

import { join } from 'path';
import { existsSync } from 'fs';
import Umzug from '@umonaca/umzug';
import { isNil, noop } from 'lodash';
import Promise from 'bluebird';
import knex, { Knex } from 'knex';
import { knexConnections } from './knexfile';

interface KnexMigrateFlags {
  to?: string;
  from?: string;
  skip?: boolean;

  migrations: string;
  env: string;
  raw?: boolean;
  only?: unknown; // ???
  step?: number; // ???
}

function knexInit(env: string = 'development') {
  let knexConnectConfig = knexConnections[env];

  if (typeof knexConnectConfig !== 'object') {
    console.error(`Malformed knex config:`);
    console.error(JSON.stringify(knexConnectConfig, null, 2));
    process.exit(1);
  }


  if (knexConnectConfig.client === 'sqlite3' || knexConnectConfig.client === 'better-sqlite3') {
    knexConnectConfig.useNullAsDefault = true;
  }

  knexConnectConfig.pool.min = 0;
  knexConnectConfig.pool.max = 10;
  knexConnectConfig.pool.idleTimeoutMillis = 1000;

  return knex(knexConnectConfig);
}

function umzugKnex(flags: KnexMigrateFlags, connection: Knex): any {
  return new Umzug({
    storage: join(__dirname, 'storage'),
    storageOptions: { connection },
    migrations: {
      params: [connection, Promise],
      path: flags.migrations,
      pattern: /^\d+_.+\.js$/,
      wrap: (fn: any) => (knex: any, Promise: any) => {
        if (flags.skip) {
          // Non standard. Mark as executed without actually executing the migration
          return Promise.resolve();
        }
        if (flags.raw) {
          return Promise.resolve(fn(knex, Promise));
        } else {
          return knex.transaction((tx: any) => Promise.resolve(fn(tx, Promise)));
        }
      }
    },
    skipTargetMigrationCheck: true
  });
}

async function umzugOptions (command: 'up' | 'skipAll', flags: KnexMigrateFlags, umzug: any) {
  if (isNil(flags.to) && isNil(flags.from) && !isNil(flags.only)) {
    return flags.only;                                                        
  }  
  const opts: { to?: string, from?: string } = {};
  if (!isNil(flags.to)) opts.to = flags.to;
  if (!isNil(flags.from)) opts.from = flags.from;

  if (!isNil(flags.step)) {
    await applyStepOption(command, umzug, opts, flags.step);
  }

  return opts;
}

async function applyStepOption (command: 'up' | 'skipAll', umzug: any, opts: { to?: string, from?: string }, steps: any) {
  // Default to 1 step if no number is provided
  if (steps === '') {
    steps = 1;
  }

  // Use the list of pending or executed migrations to determine what would happen without --step
  let migrations =
    command === 'up'
      ? await umzug.pending()
      : await umzug.executed().then((m: any) => m.reverse());

  // Remove migrations prior to the one used in --from
  // If it isn't in the list, the --from option has no effect
  if (opts.from) {
    const limit = migrations.find((m: any) => m.file.startsWith(opts.to));
    migrations = migrations.slice(Math.min(0, migrations.indexOf(limit)));
  }

  // Remove migrations after the one used in --to
  // If it isn't in the list, we remove everything, causing a 'migration not pending' notice to show
  if (opts.to) {
    const limit = migrations.find((m: any) => m.file.startsWith(opts.to));
    migrations = migrations.slice(0, migrations.indexOf(limit) + 1);
  }

  // Limit to the number of migrations available
  steps = Math.min(migrations.length, steps);

  // Override the --to option to limit the number of steps taken
  if (steps > 0) {
    opts.to = migrations[steps - 1].file;
  }
}

type KnexMigrateProgressCallback = (progress: { action: string, migration: string }) => void;
export async function knexMigrate (command: 'skipAll' | 'up', to: string, progress: KnexMigrateProgressCallback = noop) {
  const flags: KnexMigrateFlags = {
    to,
    env: process.env.KNEX_ENV || process.env.NODE_ENV || 'upgrade',
    migrations: join(__dirname, 'migrations'),
  };
  if (!existsSync(flags.migrations)) {
    console.error(`No migrations directory at '${flags.migrations}'`);
  }

  const knex = knexInit(flags.env);
  const umzug: any = umzugKnex(flags, knex);

  const genProgressFunc = (action: any) => (migration: any) => {
    progress({
      action,
      migration: join(flags.migrations, migration),
    });
  };

  umzug
    .on('migrating', genProgressFunc('migrate'))
    .on('reverting', genProgressFunc('revert'))
    .on('debug', genProgressFunc('debug'));

  const api = {
    up: async () => {
      const opts = await umzugOptions('up', flags, umzug);
      await umzug.storage.ensureTable();
      return umzug.up(opts);
    },
    
    // Non standard, used in this project only
    skipAll: async () => {
      flags.skip = true;
      const opts = await umzugOptions('up', flags, umzug);
      await umzug.storage.ensureTable();
      return umzug.up(opts);
    }
  };

  if (!(command in api)) {
    throw new Error('Unknown command: ' + command);
  }

  try {
    return await api[command].apply(null, flags);
  } finally {
    umzug.storage.knex.destroy();
  }
}