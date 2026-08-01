#!/usr/bin/env node
/**
 * 更新 dlsite-tag-map.ts 的自动化脚本（二方维护脚本，不随服务器代码运行）。
 *
 * 用法:
 *   node scripts/update-dlsite-tag-map.js                     # 使用默认 API 地址
 *   node scripts/update-dlsite-tag-map.js https://api.asmr.one/api/tags/
 *
 * 行为:
 *   1. 请求 tags API，解析每个 tag 的 id → 多语言名称映射
 *   2. 读取现有 src/scraper/dlsite-tag-map.ts，找出已有 id
 *   3. 只把新增的 tag 写入 dlsite-tag-map.ts（保持原有数据不动）
 *   4. 输出新增数量；无新增时提示无需更新
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_URL = 'https://api.asmr.one/api/tags/';
const MAP_FILE = path.join(__dirname, '..', 'src', 'scraper', 'dlsite-tag-map.ts');
const LOCALES = ['en-us', 'ja-jp', 'zh-cn'];

function escapeName(name) {
  return name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** 从现有 ts 文件中提取已存在的 tag id */
function readExistingIds(content) {
  const ids = new Set();
  const re = /^\s*(\d+):\s*\{/gm;
  let m;
  while ((m = re.exec(content)) !== null) {
    ids.add(Number(m[1]));
  }
  return ids;
}

/** 把新 tag 序列化为 ts 条目 */
function serializeEntry(tag) {
  const i18n = tag.i18n || {};
  const parts = [];
  for (const locale of LOCALES) {
    const name = (i18n[locale] || {}).name;
    if (name) parts.push(`'${locale}': '${escapeName(name)}'`);
  }
  // i18n 三种语言全为空时，用顶层 name 兜底填入 ja-jp（回退链终点）
  if (parts.length === 0 && tag.name) {
    parts.push(`'ja-jp': '${escapeName(tag.name)}'`);
  }
  if (parts.length === 0) return null;
  return `  ${tag.id}: { ${parts.join(', ')} },`;
}

async function main() {
  const url = process.argv[2] || DEFAULT_URL;
  console.log(`[update-dlsite-tag-map] 请求 ${url}`);

  let tags;
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    tags = await resp.json();
  } catch (err) {
    console.error(`[update-dlsite-tag-map] 请求失败: ${err.message}`);
    process.exit(1);
  }
  if (!Array.isArray(tags)) {
    console.error(`[update-dlsite-tag-map] 响应不是数组，可能 API 结构已变更`);
    process.exit(1);
  }
  console.log(`[update-dlsite-tag-map] 共获取 ${tags.length} 个 tag`);

  const existing = fs.readFileSync(MAP_FILE, 'utf-8');
  const existingIds = readExistingIds(existing);
  console.log(`[update-dlsite-tag-map] 现有映射 ${existingIds.size} 个`);

  // 按 id 排序，只保留新增
  const sorted = tags.slice().sort((a, b) => a.id - b.id);
  const newEntries = [];
  for (const tag of sorted) {
    if (existingIds.has(tag.id)) continue;
    const line = serializeEntry(tag);
    if (line) newEntries.push(line);
  }

  if (newEntries.length === 0) {
    console.log('[update-dlsite-tag-map] 无新增 tag，无需更新');
    return;
  }

  // 在最后一个条目后、收尾 "};" 前插入新条目
  const insertAt = existing.lastIndexOf('};');
  if (insertAt === -1) {
    console.error('[update-dlsite-tag-map] 无法定位映射表结尾，请手动检查文件格式');
    process.exit(1);
  }
  const newContent = existing.slice(0, insertAt) + newEntries.join('\n') + '\n' + existing.slice(insertAt);
  fs.writeFileSync(MAP_FILE, newContent, 'utf-8');

  console.log(`[update-dlsite-tag-map] 已新增 ${newEntries.length} 个 tag: ${newEntries.map((l) => l.trim().split(':')[0]).join(', ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
