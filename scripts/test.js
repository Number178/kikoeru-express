#!/usr/bin/env node
/**
 * node:test 没有配置文件机制，参数又多；这里用一个 runner + test.config.json 收敛：
 *
 *   node scripts/test.js                 # 跑测试
 *   node scripts/test.js --coverage      # 覆盖率 + 阈值
 *   node scripts/test.js --shard=1/3     # 分片（也支持 SHARD/TOTAL 环境变量）
 *   node scripts/test.js --watch         # watch（配合 tsc --watch 用）
 *
 * 前置：npm run build:test 已产出 dist-test。
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const configPath = path.join(repoRoot, 'test.config.json');
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));

const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const value = (name) => {
  const withEq = argv.filter((a) => a.startsWith(name + '=')).pop();
  if (withEq) return withEq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i >= 0) {
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) return next;
  }
  return undefined;
};

const args = ['--test'];
if (cfg.forceExit) args.push('--test-force-exit');
if (cfg.timeoutMs) args.push('--test-timeout=' + cfg.timeoutMs);
if (cfg.concurrency) args.push('--test-concurrency=' + cfg.concurrency);
if (has('--watch')) args.push('--watch');

const shard = value('--shard') || process.env.SHARD;
if (shard) {
  const [index, total] = shard.includes('/') ? shard.split('/') : [shard, String(cfg.shards)];
  const totalCount = total || process.env.TOTAL || String(cfg.shards);
  args.push('--test-shard=' + index + '/' + totalCount);
}

if (has('--coverage')) {
  args.push('--experimental-test-coverage');
  const thresholds = (cfg.coverage && cfg.coverage.thresholds) || {};
  if (thresholds.lines) args.push('--test-coverage-lines=' + thresholds.lines);
  if (thresholds.functions) args.push('--test-coverage-functions=' + thresholds.functions);
  if (thresholds.branches) args.push('--test-coverage-branches=' + thresholds.branches);
  for (const exclude of (cfg.coverage && cfg.coverage.exclude) || []) {
    args.push('--test-coverage-exclude=' + exclude);
  }
}

for (const req of cfg.require || []) args.push('--require', req);
args.push(cfg.testGlob);

console.log('[test] node ' + args.join(' '));
const result = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: repoRoot });
process.exit(result.status === null ? 1 : result.status);
