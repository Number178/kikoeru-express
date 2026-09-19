/**
 * 扫描范围（限定媒体库）。
 *
 * 管理后台的扫描按钮支持只扫描部分媒体库，避免每次小改动都要全量扫一遍：
 *  - 进程内任务（作品文件扫描队列）直接把参数传进来；
 *  - fork 出来的扫描子进程通过环境变量 KIKOERU_SCAN_ROOT_FOLDERS 传入
 *    （各子进程入口的 argv 已被 yargs 占用，用环境变量最省事且不影响既有参数解析）。
 *
 * 约定：**空列表 = 不限制（全部媒体库）**。
 */

/** fork 扫描子进程时注入「本次扫描限定哪些媒体库」的环境变量名 */
export const SCAN_ROOT_FOLDERS_ENV = 'KIKOERU_SCAN_ROOT_FOLDERS';

/**
 * 「清理失效作品数据」专用：是否连带清理「所属媒体库已不存在」的作品。
 * 这类作品的 root_folder 不在 config.rootFolders 里，勾选框里根本没有它们，
 * 因此必须由用户在弹窗里明确选择（是/否），不能靠勾选范围推断。
 */
export const SCAN_INCLUDE_ORPHANS_ENV = 'KIKOERU_SCAN_INCLUDE_ORPHANS';

/**
 * 「清理失效作品数据」专用：勾选框是否为「全选」。
 * 前端全选时 rootFolders 传空数组，与「一个媒体库都没勾」无法区分，
 * 而清理时两者含义不同（前者=全部已配置媒体库，后者=只清理孤儿作品），所以单独传一个开关。
 */
export const SCAN_ALL_ROOT_FOLDERS_ENV = 'KIKOERU_SCAN_ALL_ROOT_FOLDERS';

/**
 * 管理后台扫描请求携带的参数（socket 事件 payload 与 REST body 共用这套形状）。
 * 前端「扫描范围」勾选框全选时传空数组，语义为「全部媒体库」。
 */
export interface ScanScopePayload {
  /** 本次扫描限定的媒体库别名列表；省略或空数组 = 全部媒体库 */
  rootFolders?: string[];
  /**
   * 仅「清理失效作品数据」使用：是否连带清理所属媒体库已不存在的作品。
   * 省略/false = 不清理这类作品。
   */
  includeOrphanWorks?: boolean;
  /**
   * 仅「清理失效作品数据」使用：勾选框是否全选（true 时忽略 rootFolders，按「全部已配置媒体库」处理）。
   * 为 false/省略且 rootFolders 为空时表示「一个已配置的媒体库都没勾」。
   */
  allRootFolders?: boolean;
}

/** 解析「是否清理孤儿作品」开关（socket/REST 的布尔值，或子进程环境变量的 '1'） */
export function parseIncludeOrphanWorks(raw: boolean | string | null | undefined): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') return raw === '1' || raw.toLowerCase() === 'true';
  return false;
}

/** 子进程：读取 fork 时注入的「是否清理孤儿作品」开关 */
export function includeOrphanWorksFromEnv(): boolean {
  return parseIncludeOrphanWorks(process.env[SCAN_INCLUDE_ORPHANS_ENV]);
}

/** 子进程：读取 fork 时注入的「勾选框是否全选」开关 */
export function allRootFoldersFromEnv(): boolean {
  return parseIncludeOrphanWorks(process.env[SCAN_ALL_ROOT_FOLDERS_ENV]);
}

/**
 * 解析媒体库名列表：数组来自 socket/REST 参数，逗号分隔字符串来自环境变量。
 * 逐个元素校验类型，非法输入按「空 = 全部媒体库」处理（宁可不加限制，也不要静默漏扫）。
 */
export function parseScanRootFolders(raw: string | readonly string[] | null | undefined): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw.split(',').map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

/** 解析 socket/REST 传来的扫描范围（字段缺失或类型不符时按「全部媒体库」处理） */
export function parseScanScopePayload(payload: ScanScopePayload | null | undefined): string[] {
  return parseScanRootFolders(payload?.rootFolders);
}

/** 子进程：读取 fork 时注入的扫描范围 */
export function scanRootFoldersFromEnv(): string[] {
  return parseScanRootFolders(process.env[SCAN_ROOT_FOLDERS_ENV]);
}

/** 某个媒体库是否在本次扫描范围内（范围为空视为全部） */
export function isRootFolderSelected(name: string, selected: string[]): boolean {
  return selected.length === 0 || selected.includes(name);
}

/** 过滤出本次要扫描的媒体库 */
export function filterByScanScope<T extends { name: string }>(items: T[], selected: string[]): T[] {
  return selected.length === 0 ? items : items.filter((item) => selected.includes(item.name));
}

/**
 * 给 t_work 查询加媒体库过滤（范围为空则不加条件）。
 * 注意：t_work 的媒体库列名是 root_folder（媒体库别名）
 */
export function applyRootFolderFilter<T extends { whereIn: (column: string, values: unknown[]) => unknown }>(
  query: T,
  selected: string[],
): T {
  if (selected.length === 0) return query;
  return query.whereIn('root_folder', selected) as T;
}

/** 日志用：把扫描范围描述成人话 */
export function describeScanScope(selected: string[]): string {
  return selected.length === 0 ? '全部媒体库' : `媒体库 ${selected.join('、')}`;
}
