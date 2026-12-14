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
 * 官方错误码（https://developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes，
 * 核对于 2026-12-14）。不在表内的值写成 `E_UNKNOWN`，避免把任意字符串写进日志和观测。
 */
const KNOWN_CODES = new Set([
  'E_VALIDATION_ERROR',
  'E_FIELD_MISSING',
  'E_TOO_MANY_RECIPIENTS',
  'E_TOO_MANY_ATTACHMENTS',
  'E_SENDER_NOT_VERIFIED',
  'E_SENDER_DOMAIN_NOT_AVAILABLE',
  'E_SENDER_DOMAIN_NOT_CONFIGURED',
  'E_EMAIL_SENDING_NOT_READY',
  'E_RECIPIENT_NOT_ALLOWED',
  'E_RECIPIENT_PLAN_RESTRICTED',
  'E_RECIPIENT_SUPPRESSED',
  'E_ACCOUNT_SUSPENDED',
  'E_CONTENT_TOO_LARGE',
  'E_DELIVERY_FAILED',
  'E_RATE_LIMIT_EXCEEDED',
  'E_DAILY_LIMIT_EXCEEDED',
  'E_INTERNAL_SERVER_ERROR',
  'E_HEADER_NOT_ALLOWED',
  'E_HEADER_USE_API_FIELD',
  'E_HEADER_VALUE_INVALID',
  'E_HEADER_VALUE_TOO_LONG',
  'E_HEADER_NAME_INVALID',
  'E_HEADERS_TOO_LARGE',
  'E_HEADERS_TOO_MANY',
])

/**
 * 暂时性失败：限流、服务内部错误、域名开通尚未完成。其余错误码（含未知值：域名未开通、收件人被屏蔽或
 * 受套餐限制、日额度用完、参数或头部非法）重试也不会成功。
 */
const RETRYABLE_CODES = new Set([
  'E_RATE_LIMIT_EXCEEDED',
  'E_INTERNAL_SERVER_ERROR',
  'E_EMAIL_SENDING_NOT_READY',
])

/** 单个邮箱地址：本地部分由点号分隔的非空段组成（不以点号开头或结尾、不连续两个点号）+ 至少两段的域名，不含空白、括号、引号或分隔符 */
const ADDRESS =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/

/** `Name <addr>` 或 `"Name" <addr>`；不带引号的显示名不得含尖括号、引号、逗号或分号 */
const NAMED_ADDRESS = /^(?:"([^"\\]*)"|([^<>"\\,;]*?))\s*<([^<>]+)>$/

/**
 * 只接受一个发件人：`addr`、`Name <addr>`、`"Name" <addr>`。`Name <addr>` 解析成绑定接受的
 * `{ email, name }`，纯地址原样返回；含换行、多余或未闭合的尖括号、分隔符等不合法写法抛出 TypeError。
 */
function parseFrom(from: string): string | { email: string; name: string } {
  // 在原串上检查换行，不先裁掉首尾空白
  if (/[\r\n]/.test(from)) throw new TypeError('Invalid EMAIL_FROM')
  const value = from.trim()
  if (ADDRESS.test(value)) return value
  const match = NAMED_ADDRESS.exec(value)
  const email = match?.[3] ?? ''
  if (!match || !ADDRESS.test(email)) throw new TypeError('Invalid EMAIL_FROM')
  const name = (match[1] ?? match[2] ?? '').trim()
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

/**
 * 所有失败只抛固定摘要，不附带原始错误：其 message 可能回显收件人或正文，挂在 cause 上会被观测上报。
 * - 有字符串 `code`：三个暂时性官方码重试，其余（含未知值，写成 `E_UNKNOWN`）不重试；
 * - 没有 `code`：TypeError 不重试（官方说明：入参不符合接口时绑定抛无 code 的 TypeError），
 *   其他异常（网络、运行时）按暂时性失败重试。
 */
function toSendError(cause: unknown): EmailSendError {
  const code = (cause as { code?: unknown } | null)?.code
  if (typeof code === 'string') {
    const known = KNOWN_CODES.has(code) ? code : 'E_UNKNOWN'
    return new EmailSendError(`Cloudflare email ${known}`, { retryable: RETRYABLE_CODES.has(code) })
  }
  if (cause instanceof TypeError) {
    return new EmailSendError('Cloudflare email TypeError', { retryable: false })
  }
  return new EmailSendError('Cloudflare email request failed', { retryable: true })
}
