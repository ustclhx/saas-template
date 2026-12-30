import type { AuthEmail, SendAuthEmail } from '@saas/auth'
import type { Database } from '@saas/db'
import {
  EMAIL_QUEUE_MESSAGE_VERSION,
  type EmailQueueMessage,
  type EmailTemplateName,
  type EmailTemplateProps,
  parseEmailQueueMessage,
} from '@saas/email/queue'
import type { QueueProducer } from '@saas/platform'
import { newId } from '@saas/shared'
import { withRequestId } from '@saas/shared/log'
import { AUTH_EMAIL_EXPIRY } from '../features/auth/email-expiry.ts'
import { preferredLocale } from '../features/i18n/browser-locale.ts'
import { localePath } from '../features/i18n/locale-url.ts'
import { templateConfig } from './template-config.ts'

/**
 * 认证邮件的发送函数（tasks.md 3.2）：把 `createAuth` 发出的 `AuthEmail` 转成 EMAIL_QUEUE 消息，
 * 由 apps/jobs 渲染并发送。用户请求只等待入队，不受邮件服务可用性影响
 * （specs/user-auth「认证邮件异步发送」）；发送失败由队列重试。
 *
 * 接线（/api/auth 挂载处）：
 * ```ts
 * createAuth(env, db, {
 *   config,
 *   sendEmail: createQueueAuthEmailSender({
 *     queue: env.EMAIL_QUEUE,
 *     appName: config.app.name,
 *     appUrl: env.APP_URL,
 *     resolveLocale: userLocaleByEmail(db),
 *   }),
 * })
 * ```
 */

/**
 * 邀请邮件与邀请页共用的语言：收件人的语言（`user.locale`）在本站支持时用它，否则用默认语言。
 * 没注册的收件人、单语站里留着其他语言设置的旧用户都落到默认语言。
 */
function invitationLocale(locale: string | null): string {
  const { i18n } = templateConfig
  const supported = i18n.enabled && locale ? preferredLocale([locale], i18n.locales) : null
  return supported ?? i18n.defaultLocale
}

/**
 * 接受邀请页面的地址，`locale` 为邀请邮件的语言（{@link invitationLocale}）。
 * 不用 login-href.ts：后台重新验证也引用本模块，后台代码不能引用站点文案（scripts/check-admin-copy.mjs）。
 */
export function invitationUrl(appUrl: string, invitationId: string, locale: string | null): string {
  const { defaultLocale } = templateConfig.i18n
  const path = localePath('/accept-invitation', locale ?? defaultLocale, defaultLocale)
  const url = new URL(path, appUrl)
  url.searchParams.set('id', invitationId)
  return url.toString()
}

export interface QueueAuthEmailSenderOptions {
  /** `env.EMAIL_QUEUE`（测试中可传入记录消息的假实现） */
  readonly queue: Pick<QueueProducer<EmailQueueMessage>, 'send'>
  /** `template.config.ts` 的 `app.name`，随消息带给消费者用于渲染 */
  readonly appName: string
  /** `APP_URL`，用于拼接邀请链接 */
  readonly appUrl: string
  /** 按收件人邮箱查语言（`user.locale`）；不提供或查不到时用默认语言 */
  readonly resolveLocale?: (email: string) => Promise<string | null | undefined>
}

export function createQueueAuthEmailSender(options: QueueAuthEmailSenderOptions): SendAuthEmail {
  return async (email) => {
    const recipientLocale = (await options.resolveLocale?.(email.to)) ?? null
    // 邀请邮件带着本站页面的地址：语言只在这里选一次，正文与页面都用它
    const locale = email.type === 'invitation' ? invitationLocale(recipientLocale) : recipientLocale
    const { template, props } = toTemplate(email, options.appUrl, locale)
    const message = {
      v: EMAIL_QUEUE_MESSAGE_VERSION,
      template,
      props,
      to: email.to,
      locale,
      appName: options.appName,
      // 入队时生成，重试时不变：服务商据此去重
      idempotencyKey: newId(),
    } as EmailQueueMessage
    // 入队前按消费者的规则校验，格式错误在请求内暴露，而不是在队列里被静默丢弃
    if (parseEmailQueueMessage(message) === null) {
      throw new TypeError(`Invalid ${template} email message`)
    }
    await options.queue.send(withRequestId(message))
  }
}

type TemplateMessage = {
  [N in EmailTemplateName]: { template: N; props: EmailTemplateProps[N] }
}[EmailTemplateName]

/** `AuthEmail` → 模板名与 props；`locale` 是邮件的语言，邀请页的地址跟着它 */
export function toTemplate(
  email: AuthEmail,
  appUrl: string,
  locale: string | null,
): TemplateMessage {
  switch (email.type) {
    case 'verify-email':
      return { template: 'verify-email', props: { url: email.url } }
    case 'reset-password':
      return {
        template: 'reset-password',
        props: { url: email.url, expiresInMinutes: AUTH_EMAIL_EXPIRY.resetPasswordMinutes },
      }
    case 'magic-link':
      return {
        template: 'magic-link',
        props: { url: email.url, expiresInMinutes: AUTH_EMAIL_EXPIRY.magicLinkMinutes },
      }
    case 'otp':
      return {
        template: 'otp',
        props: {
          otp: email.otp,
          // 更换邮箱的验证码发往新地址，用途等同于验证邮箱
          purpose: email.purpose === 'change-email' ? 'email-verification' : email.purpose,
          expiresInMinutes: AUTH_EMAIL_EXPIRY.otpMinutes,
        },
      }
    case 'admin-step-up-code':
      return {
        template: 'admin-step-up-code',
        props: { otp: email.otp, expiresInMinutes: email.expiresInMinutes },
      }
    case 'invitation': {
      // 与自定义团队后端支持的角色一致；未知角色不发邀请邮件
      if (email.role !== 'owner' && email.role !== 'admin' && email.role !== 'member') {
        throw new TypeError(`Unsupported invitation role: ${email.role}`)
      }
      return {
        template: 'workspace-invitation',
        props: {
          url: invitationUrl(appUrl, email.invitationId, locale),
          workspaceName: email.workspaceName,
          inviterName: email.inviterName,
          role: email.role,
          expiresInDays: AUTH_EMAIL_EXPIRY.invitationDays,
        },
      }
    }
  }
}

/** 按邮箱查已注册用户的 `user.locale`；未注册（如被邀请人）返回 null。 */
export function userLocaleByEmail(db: Database) {
  return async (email: string): Promise<string | null> => {
    const row = await db.query.user.findFirst({
      columns: { locale: true },
      // Better Auth 存储小写邮箱
      where: (user, { eq }) => eq(user.email, email.toLowerCase()),
    })
    return row?.locale ?? null
  }
}
