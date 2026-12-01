/**
 * Kikoeta 歌词回写（AI 歌词落盘到音轨目录）的配置解析与鉴权。
 *
 * 回写复用 `POST /api/media/save-lrc/:id`：当写入路径以 `.kikoeta.lrc` 结尾时
 * 视为外部客户端回写，按本节规则额外校验开关与密钥。站点未开启用户验证时
 * 没有账号可校验，回写强制使用密钥；开启用户验证并选择密钥模式时，账号与
 * 密钥必须同时满足。
 */
import { createHash, timingSafeEqual } from 'crypto';

export type WritebackAuthMode = 'account' | 'account_and_key';

export interface WritebackConfigSource {
  kikoetaWritebackEnabled?: boolean | null;
  kikoetaWritebackAuth?: string | null;
  kikoetaWritebackKeyHash?: string | null;
}

export interface WritebackConfig {
  enabled: boolean;
  /** sha256(key) 的十六进制串；空串表示没有设置密钥 */
  keyHash: string;
  authMode: WritebackAuthMode;
}

export interface WritebackIdentify {
  /** 站点是否开启了用户验证（config.auth） */
  authEnabled: boolean;
  /** 已登录用户（未开启鉴权时为空） */
  user?: { name: string; group: string };
  /** 请求头 X-Kikoeru-Writeback-Key 的原值 */
  key?: string;
}

export type WritebackDenied = { status: number; code: string };

const KEY_PATTERN = /^[A-Za-z0-9]{16}$/;
const KEY_HASH_PATTERN = /^[a-f0-9]{64}$/;

/** 写回密钥固定为 16 位英文字母或数字 */
export function validWritebackKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

export function hashWritebackKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** 读取回写配置，兼容旧 config.json（字段缺失时回落到关闭 / 账号验证） */
export function getWritebackConfig(source: WritebackConfigSource): WritebackConfig {
  const savedHash = source.kikoetaWritebackKeyHash;
  const keyHash = typeof savedHash === 'string' && KEY_HASH_PATTERN.test(savedHash) ? savedHash : '';
  const authMode: WritebackAuthMode = source.kikoetaWritebackAuth === 'account' ? 'account' : 'account_and_key';
  return {
    enabled: source.kikoetaWritebackEnabled === true,
    keyHash,
    authMode,
  };
}

/** 校验请求携带的密钥是否与已保存的 hash 匹配（定长比较，避免时序侧信道） */
export function matchesWritebackKey(key: unknown, keyHash: string): boolean {
  if (!validWritebackKey(key) || !KEY_HASH_PATTERN.test(keyHash)) return false;
  const expected = Buffer.from(keyHash, 'hex');
  const actual = Buffer.from(hashWritebackKey(key), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * 判断一次回写请求是否被允许。
 * @returns 允许时返回 null；拒绝时返回 HTTP 状态码与稳定的错误码
 */
export function checkWritebackAccess(
  writeback: WritebackConfig,
  identify: WritebackIdentify,
): WritebackDenied | null {
  if (!writeback.enabled) return { status: 404, code: 'writeback_disabled' };

  // 站点未开启用户验证时没有账号可校验，必须强制使用回写密钥；
  // 未配置密钥就拒绝所有回写，避免任意客户端写入作品目录。
  if (!identify.authEnabled) {
    return checkWritebackKey(writeback, identify.key);
  }

  const user = identify.user;
  if (!user) return { status: 401, code: 'login_required' };
  if (!['user', 'administrator'].includes(user.group)) return { status: 403, code: 'role_forbidden' };

  if (writeback.authMode === 'account_and_key') {
    return checkWritebackKey(writeback, identify.key);
  }
  return null;
}

/** 校验回写密钥；未配置密钥返回 503，缺失或不匹配返回 403 */
function checkWritebackKey(writeback: WritebackConfig, key: unknown): WritebackDenied | null {
  if (!writeback.keyHash) return { status: 503, code: 'writeback_unconfigured' };
  if (!matchesWritebackKey(key, writeback.keyHash)) return { status: 403, code: 'key_invalid' };
  return null;
}

/** 对外暴露的写回能力描述（放在 /api/config/shared 里，供客户端探测） */
export type WritebackAuthentication = 'key' | 'account' | 'account_and_key';

export function getWritebackCapabilities(
  source: WritebackConfigSource,
  authEnabled: boolean,
): { enabled: boolean; authentication: WritebackAuthentication } {
  const { enabled, authMode } = getWritebackConfig(source);
  return {
    enabled,
    // 未开启用户验证时，回写固定需要密钥（没有账号可验证）
    authentication: authEnabled ? authMode : 'key',
  };
}
