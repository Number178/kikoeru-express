#!/usr/bin/env node
/**
 * 更新 dlsite-tag-map.ts 的自动化脚本（二方维护脚本，不随服务器代码运行）。
 *
 * 用法:
 *   node scripts/update-dlsite-tag-map.js                      # 同步全部数据源、全部语言
 *   node scripts/update-dlsite-tag-map.js --source=asmr        # 只同步 asmr.one
 *   node scripts/update-dlsite-tag-map.js --source=dlsite      # 只同步 DLsite genre
 *   node scripts/update-dlsite-tag-map.js --locale=zh-cn       # 只对 zh-cn 语言增量更新
 *   node scripts/update-dlsite-tag-map.js --force              # 强制覆盖已有名称（不只补缺失）
 *   node scripts/update-dlsite-tag-map.js --locale=zh-tw --source=dlsite  # 组合使用
 *
 * 数据源:
 *   1. asmr.one tags API  (https://api.asmr.one/api/tags/)      → en-us / ja-jp / zh-cn
 *   2. DLsite genre list  (https://www.dlsite.com/maniax/genre/list) → zh-tw / zh-cn / en-us / ja-jp
 *
 * 行为:
 *   1. 读取现有 src/scraper/dlsite-tag-map.ts 的 id → 语言名称映射
 *   2. 拉取各数据源，按 id 合并：新 id 新增条目；已有 id 只补齐缺失的语言（不覆盖已有值）
 *   3. 指定 --locale 时只更新该语言字段，其余语言不动
 *   4. 写回 dlsite-tag-map.ts
 */

const fs = require('fs');
const path = require('path');

const MAP_FILE = path.join(__dirname, '..', 'src', 'scraper', 'dlsite-tag-map.ts');
const ASMR_URL = 'https://api.asmr.one/api/tags/';
const DLsite_GENRE_URL = 'https://www.dlsite.com/maniax/genre/list';

// DLsite locale cookie → 映射表中的语言键
const DLsite_LOCALES = [
  { cookie: 'zh_tw', key: 'zh-tw' },
  { cookie: 'zh_cn', key: 'zh-cn' },
  { cookie: 'en_us', key: 'en-us' },
  { cookie: 'ja_jp', key: 'ja-jp' },
];

function escapeName(name) {
  return name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** 读取现有 map: { id: { locale: name } } */
function readExistingMap(content) {
  const map = {};
  const re = /^\s*(\d+):\s*\{\s*([^}]*)\s*\},?\s*$/gm;
  let m;
  while ((m = re.exec(content)) !== null) {
    const id = Number(m[1]);
    const locales = {};
    const lre = /'([a-z]{2}-[a-z]{2})'\s*:\s*'((?:[^'\\]|\\.)*)'/g;
    let lm;
    while ((lm = lre.exec(m[2])) !== null) {
      locales[lm[1]] = lm[2].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    }
    map[id] = locales;
  }
  return map;
}

/** 拉取 asmr.one tags API */
async function fetchAsmrTags(localeFilter) {
  console.log(`[update-dlsite-tag-map] 请求 asmr.one: ${ASMR_URL}`);
  const resp = await fetch(ASMR_URL);
  if (!resp.ok) throw new Error(`asmr.one HTTP ${resp.status}`);
  const tags = await resp.json();
  if (!Array.isArray(tags)) throw new Error('asmr.one 响应不是数组，API 结构可能已变更');
  console.log(`[update-dlsite-tag-map] asmr.one 共 ${tags.length} 个 tag`);

  const locales = localeFilter ? [localeFilter] : ['en-us', 'ja-jp', 'zh-cn'];
  const out = {};
  for (const tag of tags) {
    const i18n = tag.i18n || {};
    const entry = {};
    for (const locale of locales) {
      const name = (i18n[locale] || {}).name;
      if (name) entry[locale] = name;
    }
    // i18n 全空时用顶层 name 兜底填入 ja-jp（回退链终点）；仅当未指定 locale 过滤或过滤的就是 ja-jp 时生效
    if (Object.keys(entry).length === 0 && tag.name && (!localeFilter || localeFilter === 'ja-jp')) {
      entry['ja-jp'] = tag.name;
    }
    if (Object.keys(entry).length > 0) out[tag.id] = entry;
  }
  return out;
}

/** 拉取 DLsite genre list 并解析指定 locale 的名称 */
async function fetchDlsiteGenres(localeFilter) {
  const locales = localeFilter
    ? DLsite_LOCALES.filter((l) => l.key === localeFilter)
    : DLsite_LOCALES;
  const out = {};
  for (const { cookie, key } of locales) {
    console.log(`[update-dlsite-tag-map] 请求 DLsite genre list (locale=${cookie})`);
    const resp = await fetch(DLsite_GENRE_URL, { headers: { cookie: `locale=${cookie}` } });
    if (!resp.ok) throw new Error(`DLsite genre list HTTP ${resp.status}`);
    const html = await resp.text();

    // genre 链接格式: /maniax/works/genre/=/genre/XXX
    const re = /<a[^>]*href="[^"]*genre\/(\d{3})[^"]*"[^>]*>(.*?)<\/a>/gs;
    let m;
    let count = 0;
    while ((m = re.exec(html)) !== null) {
      const gid = Number(m[1]);
      let name = m[2].replace(/<[^>]+>/g, '').trim();
      name = name.replace(/\s*\(\d[\d,]*\)\s*$/, '').trim(); // 去掉作品数
      if (!name) continue;
      if (!out[gid]) out[gid] = {};
      out[gid][key] = name;
      count += 1;
    }
    console.log(`[update-dlsite-tag-map]   locale=${cookie} 解析 ${count} 个 genre`);
  }
  return out;
}

/** 把数据源合并进现有 map：新 id 新增，已有 id 补缺失语言；force 时覆盖已有值 */
function mergeIntoMap(map, source, localeFilter, force) {
  let added = 0;       // 新增条目数
  let filled = 0;      // 补齐缺失语言字段数
  let overridden = 0;  // 强制覆盖已有语言字段数
  for (const [idStr, locales] of Object.entries(source)) {
    const id = Number(idStr);
    if (!map[id]) {
      map[id] = {};
      added += 1;
    }
    for (const [locale, name] of Object.entries(locales)) {
      if (localeFilter && locale !== localeFilter) continue;
      if (map[id][locale] === undefined) {
        map[id][locale] = name;
        filled += 1;
      } else if (force && map[id][locale] !== name) {
        map[id][locale] = name;
        overridden += 1;
      }
    }
  }
  return { added, filled, overridden };
}

/** 序列化 map 回 ts 文件内容 */
function serializeMap(map) {
  const lines = [];
  lines.push('/**');
  lines.push(' * DLsite tag id → 各语言名称映射表');
  lines.push(' * 数据源: https://api.asmr.one/api/tags/ + DLsite genre list');
  lines.push(' * 由 scripts/update-dlsite-tag-map.js 自动更新，请勿手改');
  lines.push(' */');
  lines.push('');
  lines.push('/** 单个 tag 的多语言名称 */');
  lines.push('export interface TagI18n {');
  lines.push("  'en-us'?: string;");
  lines.push("  'ja-jp'?: string;");
  lines.push("  'zh-cn'?: string;");
  lines.push("  'zh-tw'?: string;");
  lines.push('  [locale: string]: string | undefined;');
  lines.push('}');
  lines.push('');
  lines.push('/**');
  lines.push(' * 根据 tagLanguage 解析 tag 名称。');
  lines.push(' * 回退顺序：精确匹配 tagLanguage → 同语言前缀（如 zh-cn 找不到时找 zh-*）→ 最终回退 ja-jp。');
  lines.push(' */');
  lines.push('export function resolveTagName(tagId: number, tagLanguage: string): string | undefined {');
  lines.push('  const entry = dlsiteTagMap[tagId];');
  lines.push('  if (!entry) return undefined;');
  lines.push('  if (entry[tagLanguage]) return entry[tagLanguage];');
  lines.push("  const prefix = tagLanguage.split('-')[0];");
  lines.push("  const prefixMatch = Object.keys(entry).find((locale) => locale.startsWith(prefix + '-'));");
  lines.push('  if (prefixMatch) return entry[prefixMatch];');
  lines.push("  return entry['ja-jp'];");
  lines.push('}');
  lines.push('');
  lines.push('/** tag id → 多语言名称映射 */');
  lines.push('export const dlsiteTagMap: Record<number, TagI18n> = {');

  const ids = Object.keys(map).map(Number).sort((a, b) => a - b);
  for (const id of ids) {
    const locales = map[id];
    const parts = [];
    for (const locale of ['en-us', 'ja-jp', 'zh-cn', 'zh-tw']) {
      if (locales[locale] !== undefined) {
        parts.push(`'${locale}': '${escapeName(locales[locale])}'`);
      }
    }
    if (parts.length === 0) continue;
    lines.push(`  ${id}: { ${parts.join(', ')} },`);
  }
  lines.push('};');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const sourceArg = args.find((a) => a.startsWith('--source='));
  const source = sourceArg ? sourceArg.split('=')[1] : 'all';
  if (!['all', 'asmr', 'dlsite'].includes(source)) {
    console.error('[update-dlsite-tag-map] 无效 --source，可选: all / asmr / dlsite');
    process.exit(1);
  }

  const localeArg = args.find((a) => a.startsWith('--locale='));
  const localeFilter = localeArg ? localeArg.split('=')[1] : undefined;
  if (localeFilter !== undefined && !['en-us', 'ja-jp', 'zh-cn', 'zh-tw'].includes(localeFilter)) {
    console.error('[update-dlsite-tag-map] 无效 --locale，可选: en-us / ja-jp / zh-cn / zh-tw');
    process.exit(1);
  }
  if (localeFilter) console.log(`[update-dlsite-tag-map] 仅增量更新语言: ${localeFilter}`);
  const force = args.includes('--force');
  if (force) console.log('[update-dlsite-tag-map] 强制模式: 将覆盖已有名称（不覆盖的字段为空时同样补齐）');

  const existing = fs.readFileSync(MAP_FILE, 'utf-8');
  const map = readExistingMap(existing);
  console.log(`[update-dlsite-tag-map] 现有映射 ${Object.keys(map).length} 个`);

  if (source === 'all' || source === 'asmr') {
    const asmr = await fetchAsmrTags(localeFilter);
    const { added, filled, overridden } = mergeIntoMap(map, asmr, localeFilter, force);
    console.log(`[update-dlsite-tag-map] asmr.one: 新增 ${added} 个，补齐 ${filled} 个，覆盖 ${overridden} 个`);
  }
  if (source === 'all' || source === 'dlsite') {
    const dlsite = await fetchDlsiteGenres(localeFilter);
    const { added, filled, overridden } = mergeIntoMap(map, dlsite, localeFilter, force);
    console.log(`[update-dlsite-tag-map] DLsite genre: 新增 ${added} 个，补齐 ${filled} 个，覆盖 ${overridden} 个`);
  }

  const newContent = serializeMap(map);
  if (newContent === existing) {
    console.log('[update-dlsite-tag-map] 无变化，无需更新');
    return;
  }
  fs.writeFileSync(MAP_FILE, newContent, 'utf-8');
  console.log(`[update-dlsite-tag-map] 已写入 ${MAP_FILE}，共 ${Object.keys(map).length} 个 tag`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
