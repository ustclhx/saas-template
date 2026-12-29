import type { TemplateConfig } from '@saas/config'
import type { Database, User } from '@saas/db'

/** 用户设置页（/account）需要的数据：只包含当前用户自己的字段 */
export interface AccountView {
  readonly user: {
    readonly id: string
    readonly name: string
    readonly email: string
    readonly emailVerified: boolean
    readonly image: string | null
    readonly locale: string | null
    readonly timezone: string | null
    readonly twoFactorEnabled: boolean
  }
  /** 是否有密码凭据：用第三方账号、邮箱验证码或登录链接注册的账号没有密码，不能修改密码或开启两步验证 */
  readonly hasPassword: boolean
  /** 是否绑定了第三方账号；没有密码时，据此说明用什么方式登录 */
  readonly socialLogin: boolean
  /** 没有密码时能否经找回密码页设置一个：模板配置 `auth.emailPassword` */
  readonly passwordAvailable: boolean
  /** 模板配置 `auth.twoFactor` */
  readonly twoFactorAvailable: boolean
  /** 可选的界面语言（模板配置 `i18n.locales`） */
  readonly locales: readonly string[]
}

/** `user` 来自 `requireFreshSession`（已按数据库校验会话与封禁） */
export async function loadAccount(
  db: Database,
  user: User,
  config: TemplateConfig,
): Promise<AccountView> {
  const accounts = await db.query.account.findMany({
    columns: { providerId: true, password: true },
    where: (a, { eq }) => eq(a.userId, user.id),
  })
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      image: user.image,
      locale: user.locale,
      timezone: user.timezone,
      twoFactorEnabled: user.twoFactorEnabled === true,
    },
    hasPassword: accounts.some((a) => a.providerId === 'credential' && a.password),
    socialLogin: accounts.some((a) => a.providerId !== 'credential'),
    passwordAvailable: config.auth.emailPassword,
    twoFactorAvailable: config.auth.twoFactor,
    locales: config.i18n.locales,
  }
}
