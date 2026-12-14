/**
 * 第三方登录返回的邮箱能不能当作「已验证」（docs/04-auth-and-tenancy.md §1「第三方登录与同邮箱关联」）。
 *
 * Better Auth 把提供方给的 emailVerified 原样用于两件事：新用户的邮箱验证标记，以及按同邮箱把
 * 新的第三方身份自动并入已有账号（并直接建立该账号的会话）。所以这里只认能证明「邮箱现在归这个
 * 第三方账号控制」的情况，其他一律按未验证处理：不自动关联，新用户需要照常走邮箱验证。
 */

/** Google 自己托管、不会转给他人的邮箱域名 */
const GOOGLE_MAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com'])

/**
 * Google ID token 的声明。Google 说明：只有 Gmail 地址，或带 `hd`（Workspace 托管域）的地址，
 * `email_verified=true` 才能证明该邮箱当前归这个 Google 账号控制；其他地址只说明曾经验证过。
 * 出处：https://developers.google.com/identity/gsi/web/guides/verify-google-id-token（核对于 2026-12-15）
 */
export function googleEmailOwnershipProven(profile: {
  readonly email?: unknown
  readonly email_verified?: unknown
  readonly hd?: unknown
}): boolean {
  if (profile.email_verified !== true || typeof profile.email !== 'string') return false
  const at = profile.email.lastIndexOf('@')
  if (at < 1) return false
  const domain = profile.email.slice(at + 1).toLowerCase()
  if (GOOGLE_MAIL_DOMAINS.has(domain)) return true
  return typeof profile.hd === 'string' && profile.hd.toLowerCase() === domain
}
