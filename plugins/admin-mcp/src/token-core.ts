import { Buffer } from 'node:buffer'

// 管理员 API 令牌的纯逻辑（add-growth-autoprovision 决策 4）。后台 tokens.ts 与命令行
// scripts/growth 共用：本文件不得使用路径别名，也不依赖 web 运行时或数据库，Node 可直接去类型导入。

export const DAY_MS = 86_400_000
/** 未指定期限时的默认有效期（天），不超过部署配置的 maxTokenDays。 */
export const DEFAULT_TOKEN_DAYS = 90
export const TOKEN_PREFIX_LENGTH = 12
export const ADMIN_TOKEN_SCOPES = ['admin:read', 'admin:write'] as const
export type AdminTokenScope = (typeof ADMIN_TOKEN_SCOPES)[number]

const tokenPattern = /^xat_[A-Za-z0-9_-]{43}$/

/** `xat_` 加 32 字节随机数的 base64url（43 个字符）。 */
export function generateAdminToken(): string {
  return `xat_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`
}

export function isAdminTokenFormat(token: string): boolean {
  return tokenPattern.test(token)
}

/** 数据库只存 SHA-256 十六进制摘要。 */
export async function hashAdminToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Buffer.from(digest).toString('hex')
}

/** 后台列表显示的前缀，属于标识而不是密钥。 */
export function adminTokenPrefix(token: string): string {
  return token.slice(0, TOKEN_PREFIX_LENGTH)
}

/** 必须包含 admin:read，且不重复、不含未知 scope。 */
export function isValidAdminTokenScopes(scopes: readonly string[]): scopes is AdminTokenScope[] {
  return (
    scopes.every((scope) => (ADMIN_TOKEN_SCOPES as readonly string[]).includes(scope)) &&
    scopes.includes('admin:read') &&
    new Set(scopes).size === scopes.length
  )
}

export function defaultAdminTokenExpiry(now: number, maxTokenDays: number): Date {
  return new Date(now + Math.min(DEFAULT_TOKEN_DAYS, maxTokenDays) * DAY_MS)
}

/** 到期时间须晚于现在，且不超过 maxTokenDays。 */
export function isAdminTokenExpiryAllowed(
  expiresAt: Date,
  now: number,
  maxTokenDays: number,
): boolean {
  const time = expiresAt.getTime()
  return time > now && time <= now + maxTokenDays * DAY_MS
}
