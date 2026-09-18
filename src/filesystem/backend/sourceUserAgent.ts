/**
 * 网盘直链的 User-Agent 判定。
 *
 * 部分网盘 CDN 会把下载签名绑定在特定 User-Agent 上，第三方客户端（ffprobe/ffmpeg 等）
 * 用默认 UA 请求会直接被拒。百度网盘的典型表现是 HTTP 403：
 *   {"error_code":31362,"error_msg":"sign error"}
 * 此时把 UA 设为 `pan.baidu.com` 即可正常访问。
 *
 * OpenList 的 /api/fs/get 本可通过 `header` 字段下发这类要求，但并非所有驱动都会填充
 * （实测 BaiduNetdisk 返回空字符串），因此这里按直链域名兜底判定。
 */

interface UserAgentRule {
  /** 匹配该域名本身或其子域名 */
  host: string;
  userAgent: string;
}

const USER_AGENT_RULES: UserAgentRule[] = [
  // 百度网盘 dlink：xxx.baidupcs.com / d.pcs.baidu.com / pan.baidu.com 等
  { host: 'baidupcs.com', userAgent: 'pan.baidu.com' },
  { host: 'pcs.baidu.com', userAgent: 'pan.baidu.com' },
  { host: 'pan.baidu.com', userAgent: 'pan.baidu.com' },
];

/**
 * 根据媒体源（本地路径或 http(s) 直链）判断请求时应使用的 User-Agent。
 * 无需特殊 UA 时返回 null；本地路径一律返回 null。
 */
export function getSourceUserAgent(source: string): string | null {
  let host: string;
  try {
    const url = new URL(source);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    host = url.hostname.toLowerCase();
  } catch {
    // 不是合法 URL，按本地路径处理
    return null;
  }

  for (const rule of USER_AGENT_RULES) {
    if (host === rule.host || host.endsWith('.' + rule.host)) {
      return rule.userAgent;
    }
  }
  return null;
}
