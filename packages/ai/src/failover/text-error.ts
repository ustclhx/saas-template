import { AppError, INTERNAL_ERROR_CODE, stackFrames } from '@saas/shared'
import { AISDKError, APICallError, RetryError } from 'ai'
import { canFailover, type FailureKind, failureKindFromStatus, failureKindOf } from './failure.ts'

/**
 * 服务商给出的 HTTP 状态，重试、备用切换、日志与界面提示都从这里读。三种形态的状态都在 `statusCode`：
 * 连接阶段的 `APICallError`、流内 error 分片的原始对象（不是 Error 实例，备用链与重试读到的是它）、
 * 以及 `streamText` 回调里归一化后的 `StreamProviderError`（按已安装 ai 7.0.127 核对于 2026-12-29）。
 */
function statusOf(error: unknown): number | undefined {
  const status = (error as { statusCode?: unknown } | null | undefined)?.statusCode
  return typeof status === 'number' ? status : undefined
}

/**
 * 文本模型错误分类（add-media-provider-fallback 决策 D7）：带 HTTP 状态的服务商错误按状态归类
 * （429 → rate_limited，401/403 → auth，5xx → provider_error，其余 4xx → rejected_input，
 * 无状态码的网络错误 → provider_error），其他异常沿用共用的 `failureKindOf`。
 * 出处：AI SDK `APICallError`（https://ai-sdk.dev/docs/reference/ai-sdk-errors/ai-api-call-error，
 * 与已安装 @ai-sdk/provider 4.0.21 类型核对于 2026-11-27）。
 */
export function failureKindOfTextError(error: unknown): FailureKind {
  const status = statusOf(error)
  if (status !== undefined || APICallError.isInstance(error)) return failureKindFromStatus(status)
  return failureKindOf(error)
}

/** 输出前可以用同一模型再试的失败：SDK 判定可重试的状态码、网络异常、空回复与上游超时；确定的业务拒绝不重试。 */
export function isRetryableTextError(error: unknown): boolean {
  if (APICallError.isInstance(error)) return error.isRetryable
  const status = statusOf(error)
  if (status !== undefined)
    return (
      (error as { isRetryable?: boolean }).isRetryable ??
      // 与 AI SDK 归一化流错误时的默认值一致
      ([408, 409, 429].includes(status) || status >= 500)
    )
  // 网络断流、超时及 fetch 异常没有 HTTP 状态；确定业务拒绝不能自动重试。
  return (
    !(error instanceof AppError) ||
    error.code === 'AI_EMPTY_REPLY' ||
    error.code === 'AI_UPSTREAM_TIMEOUT'
  )
}

/** 与 AI SDK `handleFetchError` 认定的网络错误码一致；SDK 只处理连接阶段，读流时断开的错误须自行识别。 */
const NETWORK_ERROR_CODES: ReadonlySet<unknown> = new Set([
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
])
/** 没有错误码、只能按消息认的：fetch 的通用失败与 Cloudflare Workers 的断线。 */
const NETWORK_ERROR_MESSAGES: ReadonlySet<string> = new Set([
  'fetch failed',
  'failed to fetch',
  'network connection lost.',
])

/** 沿 cause 链逐个查看，最多 8 层（防循环）。 */
function someInChain(error: unknown, matches: (link: Error) => boolean): boolean {
  let link = error
  for (let depth = 0; depth < 8 && link instanceof Error; depth++) {
    if (matches(link)) return true
    link = link.cause
  }
  return false
}

/** 能确认属于服务商故障、智能体可以再试的失败：可重试的 5xx 与能认出的网络异常；429 等 4xx 和认不出的本地异常不算。 */
export function isTextProviderFault(error: unknown): boolean {
  if (!isRetryableTextError(error)) return false
  const status = statusOf(error)
  if (status !== undefined) return status >= 500
  // SDK 只在认出网络错误时给出「可重试但没有状态」的 APICallError
  if (APICallError.isInstance(error)) return true
  return someInChain(
    error,
    (link) =>
      NETWORK_ERROR_CODES.has((link as { code?: unknown }).code) ||
      NETWORK_ERROR_MESSAGES.has(link.message.toLowerCase()),
  )
}

export interface TextErrorFields {
  /** 错误类名或错误码 */
  readonly errorCode: string
  /** 服务商返回的 HTTP 状态码；没有收到响应时省略 */
  readonly statusCode?: number
  readonly retryable: boolean
  /** 底层错误（`cause`）的错误码或类名，如连接被重置 */
  readonly causeType?: string
}

const IDENTIFIER = /^[A-Za-z0-9_]{1,64}$/

function identifierOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const { code, name } = error as { code?: unknown; name?: unknown }
  return [code, name].find(
    (value): value is string => typeof value === 'string' && IDENTIFIER.test(value),
  )
}

/** 模型调用失败的日志字段：只取状态与错误类型，不取 message、请求内容、响应正文和响应头。 */
export function textErrorFields(error: unknown): TextErrorFields {
  const statusCode = statusOf(error)
  const causeType = identifierOf((error as { cause?: unknown } | null | undefined)?.cause)
  return {
    errorCode: identifierOf(error) ?? 'UNKNOWN',
    ...(statusCode === undefined ? {} : { statusCode }),
    retryable: isRetryableTextError(error),
    ...(causeType === undefined ? {} : { causeType }),
  }
}

export const AI_PROVIDER_ERROR = 'AI_PROVIDER_ERROR'

/** 给界面的错误码，只有这几个：服务商未配置、服务商侧原因（5xx、限流、网络、凭据）、其他；具体类型只进日志。 */
export function textErrorCode(error: unknown): string {
  const kind = failureKindOfTextError(error)
  if (kind === 'unavailable') return 'AI_PROVIDER_NOT_CONFIGURED'
  return canFailover(kind) ? AI_PROVIDER_ERROR : INTERNAL_ERROR_CODE
}

/** 流内 error 片段的文字：与接口报错同一 JSON 结构，界面按 `error.code` 显示提示，不带原始错误。 */
export function textErrorBody(error: unknown): string {
  return JSON.stringify({ error: { code: textErrorCode(error), message: 'The reply failed' } })
}

/**
 * 上报监控或写日志用的错误：AI SDK 的错误消息可能就是服务商返回的原文，换成固定消息加诊断字段，调用栈只留帧、不带 cause；
 * 其他异常原样返回。
 */
export function reportableTextError(error: unknown): unknown {
  // 流内 error 分片的原始对象不是 Error 实例，同样来自服务商
  if (error instanceof Error && !someInChain(error, (link) => AISDKError.isInstance(link)))
    return error
  const { errorCode, statusCode, causeType } = textErrorFields(
    RetryError.isInstance(error) ? error.lastError : error,
  )
  const details = [errorCode, statusCode, causeType].filter((value) => value !== undefined)
  const report = new Error(`Model call failed: ${details.join(' ')}`)
  report.name = 'TextModelError'
  if (error instanceof Error)
    report.stack = `${report.name}: ${report.message}\n${stackFrames(error.stack) ?? ''}`
  return report
}
