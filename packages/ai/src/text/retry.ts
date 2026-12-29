import type { LanguageModel } from 'ai'
import { probe, replay } from './stream-probe.ts'

type LanguageModelV4 = Extract<LanguageModel, { specificationVersion: 'v4' }>

/** 输出前失败后同模型重试的等待时间，依次为第 1、2 次重试。 */
export const TEXT_RETRY_DELAYS_MS = [1000, 3000] as const

/** 等待之后至少还要剩这么久才值得再请求一次；与文本对话的上游空闲超时一样是 60 秒。 */
export const TEXT_RETRY_MIN_REQUEST_MS = 60_000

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
  /** 本次调用的绝对截止时间（毫秒时间戳）：剩余时间不够等待加一次请求就不再试 */
  readonly deadline?: number
  /** 到截止时间即中止的信号，与调用方的停止信号一起交给第二次请求；定时器由调用方持有并清理 */
  readonly deadlineSignal?: AbortSignal
  /** 决定再试、开始等待前 */
  readonly onRetry?: (error: unknown) => void
  /** 等待结束：`retrying` 为 false 表示等待期间被停止或时间不够，不再请求 */
  readonly onWaited?: (error: unknown, retrying: boolean) => void
  readonly delay?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
}

/**
 * 流式调用在首个输出前失败时，同一模型再试一次；第二次的结果（含失败）原样交给调用方。
 * 套在备用链外面：整条链都失败才重试，重试仍从主模型开始。有输出后的错误从不重试，工具调用开始也算输出。
 * 不理会中止信号的上游不另做处理：停止与截止只经 `abortSignal` 传给它。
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
      const { deadline, deadlineSignal } = options
      const hasTime = (wait: number) =>
        deadline === undefined || Date.now() + wait + TEXT_RETRY_MIN_REQUEST_MS <= deadline
      const canRetry = (error: unknown) =>
        !signal?.aborted && hasTime(TEXT_RETRY_DELAYS_MS[0]) && options.shouldRetry(error)
      let failure: unknown
      try {
        const result = await model.doStream(call)
        const reader = result.stream.getReader()
        const probed = await probe(reader)
        if (
          !(probed.status === 'error-part' || probed.status === 'thrown') ||
          probed.buffered.some((part) => part.type === 'tool-input-start') ||
          !canRetry(probed.error)
        )
          return { ...result, stream: replay(reader, probed) }
        // 不等取消完成：上游不返回时不能卡住重试
        void reader.cancel().catch(() => undefined)
        failure = probed.error
      } catch (error) {
        if (!canRetry(error)) throw error
        failure = error
      }
      options.onRetry?.(failure)
      await delay(TEXT_RETRY_DELAYS_MS[0], signal)
      const retrying = !signal?.aborted && hasTime(0)
      options.onWaited?.(failure, retrying)
      // 等待期间被停止：不再请求服务商，按中止结束
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (!retrying) throw failure
      if (!deadlineSignal) return model.doStream(call)
      return model.doStream({
        ...call,
        abortSignal: signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal,
      })
    },
  }
}
