import { createDeepSeek } from '@ai-sdk/deepseek'
import { AppError } from '@saas/shared'
import { APICallError, type LanguageModel, streamText } from 'ai'
import { convertReadableStreamToArray } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import {
  AI_PROVIDER_ERROR,
  failureKindOfTextError,
  isRetryableTextError,
  isTextProviderFault,
  reportableTextError,
  textErrorBody,
  textErrorCode,
  textErrorFields,
} from '../failover/text-error.ts'
import { fallbackLanguageModel } from './fallback.ts'
import {
  type RetryBeforeOutputOptions,
  retryBeforeOutput,
  TEXT_RETRY_DELAYS_MS,
  TEXT_RETRY_MIN_REQUEST_MS,
  textRetryDelay,
} from './retry.ts'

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
const reset = () => Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })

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
  const run = (
    scripts: Parameters<typeof scripted>[0],
    signal?: AbortSignal,
    options: Partial<RetryBeforeOutputOptions> = {},
  ) => {
    const { model, doStream } = scripted(scripts)
    const onRetry = vi.fn()
    const delay = vi.fn(async () => {})
    const onWaited = vi.fn()
    const wrapped = retryBeforeOutput(model, {
      shouldRetry: isTextProviderFault,
      onRetry,
      onWaited,
      delay,
      ...options,
    })
    return {
      onWaited,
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
    ['输出前流断开', [start, reset()]],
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
      [start, delta, reset()],
      [start, delta],
    ])
    await expect(r.result).rejects.toThrow('socket closed')
    expect(r.doStream).toHaveBeenCalledOnce()
  })

  it('工具调用已开始、认不出的本地异常：不重试', async () => {
    const toolStart: Part = { type: 'tool-input-start', id: 'c', toolName: 'search' }
    const failed: Part = { type: 'error', error: apiError(500) }
    const afterTool = run([[start, toolStart, failed], [delta]])
    expect(await afterTool.result).toEqual([start, toolStart, failed])
    expect(afterTool.doStream).toHaveBeenCalledOnce()

    const local = run([new TypeError('x is not a function'), [delta]])
    await expect(local.result).rejects.toThrow('x is not a function')
    expect(local.doStream).toHaveBeenCalledOnce()
  })

  it('剩余时间不够等待加一次请求：不等待也不重试', async () => {
    const enough = TEXT_RETRY_DELAYS_MS[0] + TEXT_RETRY_MIN_REQUEST_MS
    const late = run([apiError(500), [delta]], undefined, { deadline: Date.now() + enough - 1 })
    await expect(late.result).rejects.toMatchObject({ statusCode: 500 })
    expect(late.doStream).toHaveBeenCalledOnce()
    expect(late.delay).not.toHaveBeenCalled()
  })

  it('等待超时后剩余时间不够：不再请求，交回原来的错误', async () => {
    vi.useFakeTimers()
    try {
      const r = run([apiError(500), [delta]], undefined, {
        deadline: Date.now() + TEXT_RETRY_MIN_REQUEST_MS * 2,
        delay: async () => void vi.setSystemTime(Date.now() + TEXT_RETRY_MIN_REQUEST_MS + 1),
      })
      await expect(r.result).rejects.toMatchObject({ statusCode: 500 })
      expect(r.doStream).toHaveBeenCalledOnce()
      expect(r.onWaited).toHaveBeenCalledExactlyOnceWith(expect.anything(), false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('第二次请求同时受用户停止与截止信号约束', async () => {
    const stop = new AbortController()
    const expired = new AbortController()
    const r = run([apiError(500), [start, delta]], stop.signal, { deadlineSignal: expired.signal })
    await r.result
    const [, second] = r.doStream.mock.calls as unknown as [unknown, [{ abortSignal: AbortSignal }]]
    expect(second[0].abortSignal.aborted).toBe(false)
    expired.abort('deadline')
    expect(second[0].abortSignal.reason).toBe('deadline')
  })

  it('第二次请求到截止时间：streamText 按出错结束，不算用户停止', async () => {
    const expired = new AbortController()
    let calls = 0
    const { model } = scripted([])
    const wrapped = retryBeforeOutput(
      {
        ...model,
        doStream: ({ abortSignal }) => {
          if (++calls === 1) return Promise.reject(apiError(500))
          return new Promise((_, reject) => {
            abortSignal?.addEventListener('abort', () => reject(abortSignal.reason))
            expired.abort(new DOMException('deadline', 'TimeoutError'))
          })
        },
      },
      {
        shouldRetry: isTextProviderFault,
        delay: async () => {},
        deadlineSignal: expired.signal,
      },
    )
    const onAbort = vi.fn()
    const errors: unknown[] = []
    await streamText({
      model: wrapped,
      prompt: 'hi',
      maxRetries: 0,
      abortSignal: new AbortController().signal,
      onAbort,
      onError: ({ error }) => void errors.push(error),
    }).consumeStream()
    expect(calls).toBe(2)
    expect(onAbort).not.toHaveBeenCalled()
    expect(errors).toMatchObject([{ name: 'TimeoutError' }])
  })

  it('取消第一次的流一直不返回：重试与备用切换都不等它', async () => {
    const hanging = () => ({
      stream: new ReadableStream<Part>({
        start: (controller) => controller.enqueue({ type: 'error', error: apiError(500) }),
        cancel: () => new Promise<void>(() => {}),
      }),
    })
    const good = scripted([[start, delta]])
    const first = { ...good.model, doStream: async () => hanging() }
    const chain = fallbackLanguageModel([
      { key: 'a', create: () => first },
      { key: 'b', create: () => good.model },
    ])
    const viaChain = await chain.doStream(call)
    expect(await convertReadableStreamToArray(viaChain.stream)).toEqual([start, delta])

    let calls = 0
    const once = scripted([[start, delta]])
    const wrapped = retryBeforeOutput(
      { ...once.model, doStream: async () => (++calls === 1 ? hanging() : once.doStream()) },
      { shouldRetry: isTextProviderFault, delay: async () => {} },
    )
    const { stream } = await wrapped.doStream(call)
    expect(await convertReadableStreamToArray(stream)).toEqual([start, delta])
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

describe('流内错误按服务商给出的状态处理', () => {
  /** 真实 DeepSeek SDK 加替身 fetch：HTTP 200 后在流里给出错误 */
  async function streamError(error: Record<string, unknown>) {
    const fetch = vi.fn(
      async () =>
        new Response(`data: ${JSON.stringify({ error })}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
    )
    const raw: unknown[] = []
    const normalized: unknown[] = []
    const model = retryBeforeOutput(createDeepSeek({ apiKey: 'k', fetch })('deepseek-chat'), {
      shouldRetry: (failure) => {
        raw.push(failure)
        return isTextProviderFault(failure)
      },
      delay: async () => {},
    })
    await streamText({
      model,
      prompt: 'hi',
      maxRetries: 0,
      onError: ({ error: failure }) => void normalized.push(failure),
    }).consumeStream()
    return { calls: fetch.mock.calls.length, forms: [raw[0], normalized[0]] }
  }

  it.each([
    [{ message: 'SECRET', code: 400 }, 400, 1, 'rejected_input', false, 'INTERNAL_ERROR'],
    [
      { message: 'SECRET', type: 'rate_limit_error' },
      429,
      1,
      'rate_limited',
      true,
      'AI_PROVIDER_ERROR',
    ],
    [
      { message: 'SECRET', code: 'insufficient_quota' },
      429,
      1,
      'rate_limited',
      false,
      'AI_PROVIDER_ERROR',
    ],
    [
      { message: 'SECRET', type: 'server_error' },
      500,
      2,
      'provider_error',
      true,
      'AI_PROVIDER_ERROR',
    ],
  ])('%o', async (payload, statusCode, calls, kind, retryable, code) => {
    const r = await streamError(payload)
    expect(r.calls).toBe(calls)
    // 归一化前（重试与备用切换读到的）和归一化后（日志与界面读到的）结论一致
    expect(r.forms[0]).not.toBeInstanceOf(Error)
    expect(r.forms[1]).toBeInstanceOf(Error)
    for (const form of r.forms) {
      expect(failureKindOfTextError(form)).toBe(kind)
      expect(textErrorFields(form)).toMatchObject({ statusCode, retryable })
      expect(textErrorCode(form)).toBe(code)
      const report = reportableTextError(form) as Error
      expect(report.message).toContain(String(statusCode))
      expect(`${report.message}${report.stack}`).not.toContain('SECRET')
    }
  })
})

describe('文本失败的判断与日志字段', () => {
  it('能认出的网络异常算服务商故障，认不出的本地异常不算（文本对话仍会重试）', () => {
    for (const error of [
      apiError(),
      reset(),
      new TypeError('fetch failed'),
      new Error('Network connection lost.'),
      new Error('wrapped', { cause: reset() }),
    ])
      expect(isTextProviderFault(error)).toBe(true)
    const local = new TypeError('x is not a function')
    expect(isTextProviderFault(local)).toBe(false)
    expect(isRetryableTextError(local)).toBe(true)
  })

  it('上报：模型错误换成固定消息，含 cause 里的；其他异常原样', () => {
    for (const error of [apiError(500), new Error('outer', { cause: apiError(500) })]) {
      const report = reportableTextError(error) as Error
      expect(report).toMatchObject({ name: 'TextModelError' })
      expect(report.cause).toBeUndefined()
      expect(`${report.message}${report.stack}`).not.toContain('SECRET')
      expect(report.stack).toContain('retry.test.ts')
    }
    expect((reportableTextError(apiError(500)) as Error).message).toBe(
      'Model call failed: AI_APICallError 500',
    )
    const local = new TypeError('x is not a function')
    expect(reportableTextError(local)).toBe(local)
  })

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

  it('给界面的错误码：服务商侧原因归为一个码，其他一律固定码，不透出内部类型', () => {
    expect(textErrorCode(apiError(500))).toBe(AI_PROVIDER_ERROR)
    expect(textErrorCode(new Error('Network connection lost.'))).toBe(AI_PROVIDER_ERROR)
    expect(textErrorCode(apiError(400))).toBe('INTERNAL_ERROR')
    expect(
      textErrorBody(new AppError('SECRET_CODE', 'SECRET', { status: 400, expose: false })),
    ).not.toContain('SECRET')
    expect(
      textErrorCode(new AppError('AI_PROVIDER_NOT_CONFIGURED', 'missing', { status: 503 })),
    ).toBe('AI_PROVIDER_NOT_CONFIGURED')
  })
})
