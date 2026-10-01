#!/usr/bin/env node
/**
 * 跨平台的分片测试启动器。
 *
 * 用法:
 *   node scripts/test-shard.js <shard> <total>
 *   SHARD=1 TOTAL=3 node scripts/test-shard.js
 *
 * 交给 node --test 的 --test-shard，粒度是「测试文件」：每个文件整体落在某个分片，
 * 各分片互不重叠、并集为全集。前置条件是 npm run build:test 已产出 dist-test。
 */
const { spawnSync } = require('child_process');

const shard = process.argv[2] || process.env.SHARD;
const total = process.argv[3] || process.env.TOTAL;

if (!shard || !total) {
  console.error('用法: node scripts/test-shard.js <shard> <total>');
  process.exit(1);
}

const args = [
  '--test',
  '--test-force-exit',
  '--test-timeout=120000',
  '--test-concurrency=1',
  '--test-shard=' + shard + '/' + total,
  '--require',
  './dist-test/test/setup/isolate.js',
  'dist-test/test/**/*.test.js',
];

const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
process.exit(result.status === null ? 1 : result.status);
