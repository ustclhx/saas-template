import { AppError } from '@saas/shared'
import { APICallError } from 'ai'
import { canFailover, type FailureKind, failureKindFromStatus, failureKindOf } from './failure.ts'

/**
 * 文本模型错误分类（add-media-provider-fallback 决策 D7）：AI SDK 的 `APICallError` 按 HTTP 状态归类
 * （429 → rate_limited，401/403 → auth，5xx → provider_error，其余 4xx → rejected_input，
 * 无状态码的网络错误 → provider_error），其他异常沿用共用的 `failureKindOf`。
 * 出处：AI SDK `APICallError`（https://ai-sdk.dev/docs/reference/ai-sdk-errors/ai-api-call-error，
 * 与已安装 @ai-sdk/provider 4.0.21 类型核对于 2026-11-27）。
 */
export function failureKindOfTextError(error: unknown): FailureKind {
  if (APICallError.isInstance(error)) return failureKindFromStatus(error.statusCode)
  return failureKindOf(error)
}

/** 输出前可以用同一模型再试的失败：SDK 判定可重试的状态码、网络异常、空回复与上游超时；确定的业务拒绝不重试。 */
export function isRetryableTextError(error: unknown): boolean {
  if (APICallError.isInstance(error)) return error.isRetryable
  // 网络断流、超时及 fetch 异常没有 HTTP 状态；确定业务拒绝不能自动重试。
  return (
    !(error instanceof AppError) ||
    error.code === 'AI_EMPTY_REPLY' ||
    error.code === 'AI_UPSTREAM_TIMEOUT'
  )
}

/** `isRetryableTextError` 中只属于服务商故障的部分：5xx 或没有状态码的网络错误，不含 429 等 4xx。 */
export function isTextProviderFault(error: unknown): boolean {
  if (!isRetryableTextError(error)) return false
  const status = APICallError.isInstance(error) ? error.statusCode : undefined
  return status === undefined || status >= 500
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
  const statusCode = APICallError.isInstance(error) ? error.statusCode : undefined
  const causeType = identifierOf((error as { cause?: unknown } | null | undefined)?.cause)
  return {
    errorCode: identifierOf(error) ?? 'UNKNOWN',
    ...(statusCode === undefined ? {} : { statusCode }),
    retryable: isRetryableTextError(error),
    ...(causeType === undefined ? {} : { causeType }),
  }
}

export const AI_PROVIDER_ERROR = 'AI_PROVIDER_ERROR'

/** 给界面的错误码：服务商侧原因（5xx、限流、网络、凭据）统一为一个码，其余保留原错误码或类名。 */
export function textErrorCode(error: unknown): string {
  const code = identifierOf(error) ?? 'UNKNOWN'
  if (code === 'AI_PROVIDER_NOT_CONFIGURED') return code
  return canFailover(failureKindOfTextError(error)) ? AI_PROVIDER_ERROR : code
}

/** 流内 error 片段的文字：与接口报错同一 JSON 结构，界面按 `error.code` 显示提示，不带原始错误。 */
export function textErrorBody(error: unknown): string {
  return JSON.stringify({ error: { code: textErrorCode(error), message: 'The reply failed' } })
}
