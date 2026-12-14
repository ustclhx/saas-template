import { z } from 'zod'

/**
 * 邮件发送通道的环境变量（apps/jobs 的 EMAIL_QUEUE 消费者，docs/07-infrastructure.md §4）：
 * - `EMAIL_TRANSPORT=log`（默认）：不调用外部服务，只记录收件人与模板名；没有 Resend 凭据时使用；
 * - `EMAIL_TRANSPORT=resend`：经 Resend 发送，此时 `RESEND_API_KEY` 与 `EMAIL_FROM` 必填；
 * - `EMAIL_TRANSPORT=cloudflare`：经 Cloudflare Email Sending 的 `send_email` 绑定 `EMAIL` 发送，
 *   此时 `EMAIL_FROM` 与绑定 `EMAIL` 必填，不需要密钥；只能发事务邮件，newsletter 需要 resend 通道。
 */
export const EMAIL_TRANSPORTS = ['log', 'resend', 'cloudflare'] as const
export type EmailTransport = (typeof EMAIL_TRANSPORTS)[number]

export const emailEnvShape = {
  EMAIL_TRANSPORT: z.enum(EMAIL_TRANSPORTS).default('log'),
  /** Secret */
  RESEND_API_KEY: z.string().min(1).optional(),
  /** 发件人，如 `MyApp <noreply@example.com>`，域名需已在 Resend 验证或在 Cloudflare 开通发信 */
  EMAIL_FROM: z.string().min(1).optional(),
  /** 默认回复地址（通常为 `app.supportEmail`） */
  EMAIL_REPLY_TO: z.email().optional(),
  /**
   * Cloudflare `send_email` 绑定（apps/jobs/wrangler.jsonc），保留原对象引用。
   * 只在 cloudflare 通道校验形状并要求存在：log / resend 下项目已有的同名普通变量照旧不影响校验。
   */
  EMAIL: z.unknown().optional(),
}

/** 绑定中本包校验的部分（有 `send` 方法）；完整结构类型见 `@saas/email` 的 CloudflareSendEmailBinding。 */
function isSendEmailBinding(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { send?: unknown }).send === 'function'
  )
}

/** 各通道必填的变量与绑定 */
const REQUIRED_BY_TRANSPORT = {
  log: [],
  resend: ['RESEND_API_KEY', 'EMAIL_FROM'],
  cloudflare: ['EMAIL_FROM', 'EMAIL'],
} as const satisfies Record<EmailTransport, readonly (keyof EmailEnvShape)[]>

type EmailEnvShape = typeof emailEnvShape

/**
 * 在 app 的 env schema 上加入邮件通道变量；`resend` / `cloudflare` 通道缺少必填变量或绑定时，
 * 由 `loadEnv` 按变量名报告（不含取值）。
 */
export function withEmailEnv<Shape extends z.core.$ZodShape>(schema: z.ZodObject<Shape>) {
  return schema.extend(emailEnvShape).superRefine((env, ctx) => {
    // 泛型 Shape 下 TS 无法展开合并后的输出类型，这里只读取本函数加入的字段
    const values = env as z.output<z.ZodObject<EmailEnvShape>>
    for (const key of REQUIRED_BY_TRANSPORT[values.EMAIL_TRANSPORT]) {
      if (values[key] === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'required' })
      }
    }
    if (
      values.EMAIL_TRANSPORT === 'cloudflare' &&
      values.EMAIL !== undefined &&
      !isSendEmailBinding(values.EMAIL)
    ) {
      ctx.addIssue({ code: 'custom', path: ['EMAIL'], message: 'invalid' })
    }
  })
}

export type EmailTransportConfig =
  | { readonly transport: 'log' }
  | {
      readonly transport: 'resend'
      readonly apiKey: string
      readonly from: string
      readonly replyTo: string | undefined
    }
  | {
      /** 发送用的绑定由 Cloudflare 入口从 `env.EMAIL` 取得，不放进配置 */
      readonly transport: 'cloudflare'
      readonly from: string
      readonly replyTo: string | undefined
    }

/** 把已校验的 env 收窄为发送通道配置。 */
export function emailTransportConfig(
  env: z.output<z.ZodObject<EmailEnvShape>>,
): EmailTransportConfig {
  if (env.EMAIL_TRANSPORT === 'log') return { transport: 'log' }
  if (env.EMAIL_TRANSPORT === 'cloudflare') {
    if (env.EMAIL_FROM === undefined) {
      throw new TypeError('EMAIL_TRANSPORT=cloudflare requires EMAIL_FROM')
    }
    return { transport: 'cloudflare', from: env.EMAIL_FROM, replyTo: env.EMAIL_REPLY_TO }
  }
  if (env.RESEND_API_KEY === undefined || env.EMAIL_FROM === undefined) {
    // withEmailEnv 已校验；直接传入未校验的对象时才会走到这里
    throw new TypeError('EMAIL_TRANSPORT=resend requires RESEND_API_KEY and EMAIL_FROM')
  }
  return {
    transport: 'resend',
    apiKey: env.RESEND_API_KEY,
    from: env.EMAIL_FROM,
    replyTo: env.EMAIL_REPLY_TO,
  }
}
