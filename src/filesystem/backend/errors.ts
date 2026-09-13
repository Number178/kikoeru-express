/** 抽象层统一错误类型 */

/** 远程只读媒体库上不支持的操作（HTTP 501） */
export class UnsupportedOnRemoteError extends Error {
  readonly feature: string;
  readonly rootFolderName: string;

  constructor(feature: string, rootFolderName: string) {
    super(`媒体库 "${rootFolderName}" 为远程只读媒体库，不支持该操作：${feature}`);
    this.name = 'UnsupportedOnRemoteError';
    this.feature = feature;
    this.rootFolderName = rootFolderName;
  }
}

/** config.rootFolders 中找不到对应别名 */
export class RootFolderNotFoundError extends Error {
  constructor(rootFolderName: string) {
    super(`找不到对应的 rootFolder: ${rootFolderName}，请尝试重启服务器或重新扫描.`);
    this.name = 'RootFolderNotFoundError';
  }
}

/** 远程媒体库鉴权失败（token 过期且重登仍失败） */
export class RemoteAuthError extends Error {
  constructor(rootFolderName: string, detail: string) {
    super(`远程媒体库 "${rootFolderName}" 鉴权失败：${detail}`);
    this.name = 'RemoteAuthError';
  }
}
