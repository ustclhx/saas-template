import { AppError } from '@saas/shared'
import { APICallError, type LanguageModel } from 'ai'
import { convertReadableStreamToArray } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import {
  AI_PROVIDER_ERROR,
  isRetryableTextError,
  isTextProviderFault,
  textErrorCode,
  textErrorFields,
} from '../failover/text-error.ts'
import { retryBeforeOutput, TEXT_RETRY_DELAYS_MS, textRetryDelay } from './retry.ts'

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>
type Part =
  Awaited<ReturnType<Model['doStream']>>['stream'] extends ReadableStream<infer T> ? T : never

const call = {
  prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
}
const apiError = (statusCode?: number, cause?: unknown) =>
  new APICallError({
    message: 'SECRET-MESSAGE',
    url: 'https://example.test/v1',
    requestBodyValues: { prompt: 'SECRET-PROMPT' },
    responseBody: 'SECRET-BODY',
    ...(statusCode === undefined ? { isRetryable: true } : { statusCode }),
    ...(cause === undefined ? {} : { cause }),
  })
const start: Part = { type: 'stream-start', warnings: [] }
const delta: Part = { type: 'text-delta', id: 't', delta: 'ok' }

/** 每次调用取一个脚本：Error 在连接阶段抛出，数组依次吐出（其中的 Error 让流异常） */
function scripted(scripts: Array<Error | Array<Part | Error>>) {
  const doStream = vi.fn(async () => {
    const script = scripts.shift()
    if (!script || script instanceof Error) throw script
    const parts = [...script]
    return {
      stream: new ReadableStream<Part>(
        {
          pull(controller) {
            const part = parts.shift()
            if (part === undefined) controller.close()
            else if (part instanceof Error) controller.error(part)
            else controller.enqueue(part)
          },
        },
        { highWaterMark: 0 },
      ),
    }
  })
  const model: Model = {
    specificationVersion: 'v4',
    provider: 'p',
    modelId: 'm',
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error('unused')),
    doStream,
  }
  return { model, doStream }
}

describe('retryBeforeOutput', () => {
  const run = (scripts: Parameters<typeof scripted>[0], signal?: AbortSignal) => {
    const { model, doStream } = scripted(scripts)
    const onRetry = vi.fn()
    const delay = vi.fn(async () => {})
    const wrapped = retryBeforeOutput(model, { shouldRetry: isTextProviderFault, onRetry, delay })
    return {
      doStream,
      onRetry,
      delay,
      result: (async () => {
        const { stream } = await wrapped.doStream({
          ...call,
          ...(signal ? { abortSignal: signal } : {}),
        })
        return convertReadableStreamToArray(stream)
      })(),
    }
  }

  it.each([
    ['连接阶段 500', apiError(500)],
    ['没有状态码的网络错误', new Error('Network connection lost.')],
    ['输出前的 error 分片', [start, { type: 'error', error: apiError(503) } as Part]],
    ['输出前流断开', [start, new Error('reset')]],
  ])('%s：等待后再试一次并只交出第二次的分片', async (_name, first) => {
    const r = run([first, [start, delta]])
    expect(await r.result).toEqual([start, delta])
    expect(r.doStream).toHaveBeenCalledTimes(2)
    expect(r.delay).toHaveBeenCalledExactlyOnceWith(TEXT_RETRY_DELAYS_MS[0], undefined)
    expect(r.onRetry).toHaveBeenCalledOnce()
  })

  it('第二次也失败时原样抛出，不再试第三次', async () => {
    const last = apiError(502)
    const r = run([apiError(500), last, [start, delta]])
    await expect(r.result).rejects.toBe(last)
    expect(r.doStream).toHaveBeenCalledTimes(2)
  })

  it.each([400, 401, 404, 408, 429])('%i 不重试', async (status) => {
    const error = apiError(status)
    const r = run([error, [start, delta]])
    await expect(r.result).rejects.toBe(error)
    expect(r.doStream).toHaveBeenCalledOnce()
  })

  it('已有输出后失败不重试', async () => {
    const r = run([
      [start, delta, new Error('reset')],
      [start, delta],
    ])
    await expect(r.result).rejects.toThrow('reset')
    expect(r.doStream).toHaveBeenCalledOnce()
  })

  it('已停止时不重试；等待期间停止立即结束且不再请求', async () => {
    const stopped = run([apiError(500), [delta]], AbortSignal.abort('stop'))
    await expect(stopped.result).rejects.toMatchObject({ statusCode: 500 })
    expect(stopped.onRetry).not.toHaveBeenCalled()

    const { model, doStream } = scripted([apiError(500), [delta]])
    const controller = new AbortController()
    const wrapped = retryBeforeOutput(model, {
      shouldRetry: isTextProviderFault,
      onRetry: () => controller.abort('stop'),
      delay: textRetryDelay,
    })
    await expect(
      wrapped.doStream({ ...call, abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(doStream).toHaveBeenCalledOnce()
  })
})

describe('文本失败的判断与日志字段', () => {
  it('429 只算可重试，不算服务商故障；业务拒绝两者都不算', () => {
    expect(isRetryableTextError(apiError(429))).toBe(true)
    expect(isTextProviderFault(apiError(429))).toBe(false)
    const rejected = new AppError('INPUT_TOO_LONG', 'too long', { status: 400 })
    expect(isRetryableTextError(rejected)).toBe(false)
    expect(isTextProviderFault(rejected)).toBe(false)
  })

  it('只记状态、可否重试与错误类型，不带消息、请求和响应正文', () => {
    const fields = textErrorFields(
      apiError(500, Object.assign(new Error('SECRET-CAUSE'), { code: 'ECONNRESET' })),
    )
    expect(fields).toEqual({
      errorCode: 'AI_APICallError',
      statusCode: 500,
      retryable: true,
      causeType: 'ECONNRESET',
    })
    expect(textErrorFields(undefined)).toEqual({ errorCode: 'UNKNOWN', retryable: true })
  })

  it('给界面的错误码：服务商侧原因归为一个码，请求被拒保留原码', () => {
    expect(textErrorCode(apiError(500))).toBe(AI_PROVIDER_ERROR)
    expect(textErrorCode(new Error('Network connection lost.'))).toBe(AI_PROVIDER_ERROR)
    expect(textErrorCode(apiError(400))).toBe('AI_APICallError')
    expect(
      textErrorCode(new AppError('AI_PROVIDER_NOT_CONFIGURED', 'missing', { status: 503 })),
    ).toBe('AI_PROVIDER_NOT_CONFIGURED')
  })
})
