import type { LanguageModel } from 'ai'
import { probe, replay } from './stream-probe.ts'

type LanguageModelV4 = Extract<LanguageModel, { specificationVersion: 'v4' }>

/** 输出前失败后同模型重试的等待时间，依次为第 1、2 次重试。 */
export const TEXT_RETRY_DELAYS_MS = [1000, 3000] as const

/** 用户停止必须打断退避，不再等满。 */
export function textRetryDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

export interface RetryBeforeOutputOptions {
  /** 这次失败能否再试；只在首个输出前失败、且调用方没有中止时询问。 */
  readonly shouldRetry: (error: unknown) => boolean
  readonly onRetry?: (error: unknown) => void
  readonly delay?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
}

/**
 * 流式调用在首个输出前失败时，同一模型再试一次；第二次的结果（含失败）原样交给调用方。
 * 套在备用链外面：整条链都失败才重试，重试仍从主模型开始。有输出后的错误从不重试。
 */
export function retryBeforeOutput(
  model: LanguageModelV4,
  options: RetryBeforeOutputOptions,
): LanguageModelV4 {
  const delay = options.delay ?? textRetryDelay
  return {
    specificationVersion: 'v4',
    get provider() {
      return model.provider
    },
    get modelId() {
      return model.modelId
    },
    get supportedUrls() {
      return model.supportedUrls
    },
    doGenerate: (call) => model.doGenerate(call),
    async doStream(call) {
      const signal = call.abortSignal
      const canRetry = (error: unknown) => !signal?.aborted && options.shouldRetry(error)
      try {
        const result = await model.doStream(call)
        const reader = result.stream.getReader()
        const probed = await probe(reader)
        if (
          !(probed.status === 'error-part' || probed.status === 'thrown') ||
          !canRetry(probed.error)
        )
          return { ...result, stream: replay(reader, probed) }
        await reader.cancel().catch(() => undefined)
        options.onRetry?.(probed.error)
      } catch (error) {
        if (!canRetry(error)) throw error
        options.onRetry?.(error)
      }
      await delay(TEXT_RETRY_DELAYS_MS[0], signal)
      // 等待期间被停止：不再请求服务商，按中止结束
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      return model.doStream(call)
    },
  }
}
