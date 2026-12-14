import { type EmailMessage, EmailSendError, type EmailSender, type SendResult } from './sender.ts'

/**
 * Cloudflare Email Sending 的 Workers 绑定（`send_email`）中本包用到的部分。
 * 用结构类型描述，不导入 Cloudflare 包（依赖边界见 scripts/check-deps.mjs）。
 * 接口出处：https://developers.cloudflare.com/email-service/api/send-emails/workers-api/（核对于 2026-12-14）
 */
export interface CloudflareSendEmailBinding {
  send(message: {
    to: string | string[]
    from: string | { email: string; name: string }
    subject: string
    html?: string
    text?: string
    replyTo?: string
    headers?: Record<string, string>
  }): Promise<{ messageId: string }>
}

export interface CloudflareEmailSenderOptions {
  readonly binding: CloudflareSendEmailBinding
  /** `EMAIL_FROM`，如 `MyApp <noreply@example.com>`，域名需已在 Cloudflare 开通发信 */
  readonly from: string
  /** 默认回复地址（通常为 `app.supportEmail`） */
  readonly replyTo?: string
}

/**
 * 暂时性失败：限流、服务内部错误、域名开通尚未完成。其余错误码（域名未开通、收件人被屏蔽或受套餐限制、
 * 日额度用完、参数或头部非法）重试也不会成功。
 */
const RETRYABLE_CODES = new Set([
  'E_RATE_LIMIT_EXCEEDED',
  'E_INTERNAL_SERVER_ERROR',
  'E_EMAIL_SENDING_NOT_READY',
])

const ADDRESS = /^[^\s<>@"]+@[^\s<>@"]+$/
const NAMED_ADDRESS = /^(.*?)\s*<([^<>]*)>$/

/** `Name <addr>` 解析成绑定接受的 `{ email, name }`；纯地址原样返回；格式不合法时抛出 TypeError。 */
function parseFrom(from: string): string | { email: string; name: string } {
  const value = from.trim()
  if (/[\r\n]/.test(value)) throw new TypeError('Invalid EMAIL_FROM')
  if (ADDRESS.test(value)) return value
  const match = NAMED_ADDRESS.exec(value)
  const email = match?.[2]?.trim() ?? ''
  if (!match || !ADDRESS.test(email)) throw new TypeError('Invalid EMAIL_FROM')
  const name = (match[1] ?? '').trim().replace(/^"(.*)"$/, '$1')
  return name === '' ? email : { email, name }
}

/**
 * 经 Cloudflare `send_email` 绑定发送事务邮件。绑定不支持幂等键，`idempotencyKey` 被忽略。
 * 错误信息只含错误码，不含收件人与内容。
 */
export function createCloudflareEmailSender(options: CloudflareEmailSenderOptions): EmailSender {
  const from = parseFrom(options.from)

  return {
    async send(message: EmailMessage): Promise<SendResult> {
      const replyTo = message.replyTo ?? options.replyTo
      const headers: Record<string, string> = {}
      for (const name of ['List-Unsubscribe', 'List-Unsubscribe-Post'] as const) {
        const value = message.headers?.[name]
        if (value !== undefined) {
          if (/[\r\n]/.test(value)) throw new TypeError('Invalid email header')
          headers[name] = value
        }
      }

      let result: { messageId?: unknown } | null | undefined
      try {
        result = await options.binding.send({
          from,
          to: typeof message.to === 'string' ? message.to : [...message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(replyTo === undefined ? {} : { replyTo }),
        })
      } catch (cause) {
        throw toSendError(cause)
      }

      if (typeof result?.messageId !== 'string' || result.messageId === '') {
        throw new EmailSendError('Cloudflare email response has no messageId', {
          retryable: false,
        })
      }
      return { id: result.messageId }
    },
  }
}

function toSendError(cause: unknown): EmailSendError {
  const code = (cause as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^E_[A-Z_]{1,64}$/.test(code)) {
    // 不附带原始错误：其 message 可能回显收件人地址
    return new EmailSendError(`Cloudflare email ${code}`, { retryable: RETRYABLE_CODES.has(code) })
  }
  // 没有错误码：参数不符合接口时绑定抛出 TypeError（重试无效）；其他为网络或运行时异常，按暂时性失败处理
  if (cause instanceof TypeError) {
    return new EmailSendError('Cloudflare email TypeError', { retryable: false, cause })
  }
  return new EmailSendError('Cloudflare email request failed', { retryable: true, cause })
}
