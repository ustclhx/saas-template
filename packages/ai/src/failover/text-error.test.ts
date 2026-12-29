import { createDeepSeek } from '@ai-sdk/deepseek'
import { AppError } from '@saas/shared'
import { APICallError, streamText } from 'ai'
import { describe, expect, it } from 'vitest'
import {
  AI_PROVIDER_ERROR,
  reportableTextError,
  textErrorBody,
  textErrorCode,
  textErrorFields,
} from './text-error.ts'

const apiError = (statusCode?: number, cause?: unknown) =>
  new APICallError({
    message: 'SECRET-MESSAGE\n    at secret (SECRET-FRAME.js:1:1)',
    url: 'https://example.test/v1',
    requestBodyValues: { prompt: 'SECRET-PROMPT' },
    responseBody: 'SECRET-BODY',
    ...(statusCode === undefined ? { isRetryable: true } : { statusCode }),
    ...(cause === undefined ? {} : { cause }),
  })

describe('文本模型失败的日志、提示码与上报', () => {
  it('日志字段只有状态与错误类型', () => {
    const cause = Object.assign(new Error('SECRET-CAUSE'), { code: 'ECONNRESET' })
    expect(textErrorFields(apiError(500, cause))).toEqual({
      errorCode: 'AI_APICallError',
      statusCode: 500,
      retryable: true,
      causeType: 'ECONNRESET',
    })
    expect(textErrorFields(undefined)).toEqual({ errorCode: 'UNKNOWN' })
  })

  it('提示码只有三种', () => {
    for (const error of [apiError(500), apiError(429), apiError(401), apiError()])
      expect(textErrorCode(error)).toBe(AI_PROVIDER_ERROR)
    expect(textErrorCode(apiError(400))).toBe('INTERNAL_ERROR')
    expect(textErrorCode(new AppError('AI_PROVIDER_NOT_CONFIGURED', 'x', { status: 503 }))).toBe(
      'AI_PROVIDER_NOT_CONFIGURED',
    )
    expect(textErrorBody(new AppError('SECRET_CODE', 'SECRET', { status: 400 }))).not.toContain(
      'SECRET',
    )
  })

  it.each([
    [400, 'INTERNAL_ERROR'],
    [500, AI_PROVIDER_ERROR],
  ])('流内 %i：按 streamText 归一化后的状态给提示码与日志', async (code, expected) => {
    const errors: unknown[] = []
    await streamText({
      model: createDeepSeek({
        apiKey: 'k',
        fetch: async () =>
          new Response(`data: ${JSON.stringify({ error: { message: 'SECRET', code } })}\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          }),
      })('deepseek-chat'),
      prompt: 'hi',
      maxRetries: 0,
      onError: ({ error }) => void errors.push(error),
    }).consumeStream()
    expect(textErrorCode(errors[0])).toBe(expected)
    expect(textErrorFields(errors[0]).statusCode).toBe(code)
  })

  it('上报：模型错误换成固定消息和本地调用栈，其他异常原样', () => {
    const report = reportableTextError(apiError(500)) as Error
    expect(report.message).toBe('Model call failed: AI_APICallError 500')
    expect(`${report.stack}${report.cause}`).not.toContain('SECRET')
    const local = new TypeError('x is not a function')
    expect(reportableTextError(local)).toBe(local)
  })
})
