import { INTERNAL_ERROR_CODE } from '@saas/shared'
import { AISDKError, APICallError, RetryError, StreamProviderError } from 'ai'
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

export interface TextErrorFields {
  /** 错误码或错误类名 */
  readonly errorCode: string
  /** 服务商返回的 HTTP 状态码；没有时省略 */
  readonly statusCode?: number
  /** AI SDK 标明的可否重试；不是服务商错误时省略 */
  readonly retryable?: boolean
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

/** 连接阶段的错误，或 `streamText` 回调里归一化后的流内错误 */
const isProviderError = (error: unknown): error is APICallError | StreamProviderError =>
  APICallError.isInstance(error) || StreamProviderError.isInstance(error)

/** 模型调用失败的日志字段：只取状态与错误类型，不取 message、请求内容、响应正文和响应头。 */
export function textErrorFields(error: unknown): TextErrorFields {
  const provider = isProviderError(error) ? error : undefined
  const causeType = identifierOf((error as { cause?: unknown } | null | undefined)?.cause)
  return {
    errorCode: identifierOf(error) ?? 'UNKNOWN',
    ...(provider?.statusCode === undefined ? {} : { statusCode: provider.statusCode }),
    ...(provider ? { retryable: provider.isRetryable } : {}),
    ...(causeType === undefined ? {} : { causeType }),
  }
}

export const AI_PROVIDER_ERROR = 'AI_PROVIDER_ERROR'

/** 给界面的错误码，只有三个：服务商未配置、服务商侧原因（5xx、限流、网络、凭据）、其他；具体类型只进日志。 */
export function textErrorCode(error: unknown): string {
  const kind = isProviderError(error)
    ? failureKindFromStatus(error.statusCode)
    : failureKindOfTextError(error)
  if (kind === 'unavailable') return 'AI_PROVIDER_NOT_CONFIGURED'
  return canFailover(kind) ? AI_PROVIDER_ERROR : INTERNAL_ERROR_CODE
}

/** 流内 error 片段的文字：与接口报错同一 JSON 结构，界面按 `error.code` 显示提示，不带原始错误。 */
export function textErrorBody(error: unknown): string {
  return JSON.stringify({ error: { code: textErrorCode(error), message: 'The reply failed' } })
}

/**
 * 上报监控或写日志用的错误。AI SDK 的错误消息可能就是服务商返回的原文，换成本地新建、只带诊断字段的错误；
 * 其他异常原样返回。
 */
export function reportableTextError(error: unknown): unknown {
  if (error instanceof Error && !AISDKError.isInstance(error)) return error
  const { errorCode, statusCode, causeType } = textErrorFields(
    RetryError.isInstance(error) ? error.lastError : error,
  )
  const details = [errorCode, statusCode, causeType].filter((value) => value !== undefined)
  return new Error(`Model call failed: ${details.join(' ')}`)
}
