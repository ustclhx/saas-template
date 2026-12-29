import type { LanguageModel } from 'ai'

/** 读到首个输出前的探测与重放：备用链（fallback.ts）与同模型重试（retry.ts）共用，保证「尚无输出」口径一致。 */

type LanguageModelV4 = Extract<LanguageModel, { specificationVersion: 'v4' }>
type StreamPart =
  Awaited<ReturnType<LanguageModelV4['doStream']>>['stream'] extends ReadableStream<infer T>
    ? T
    : never

/**
 * 尚未产生实际输出的分片：生命周期信息与各类「开始」标记。读到其他分片（含 finish 与未知类型）即视为已有输出，
 * 此后不再切换或重试；未知类型按已输出处理，宁可失败也不重复输出。
 */
const PRE_CONTENT_PARTS: ReadonlySet<string> = new Set([
  'stream-start',
  'response-metadata',
  'raw',
  'ping',
  'text-start',
  'reasoning-start',
  'tool-input-start',
])

type ProbeResult =
  | { readonly status: 'content' | 'done'; readonly buffered: StreamPart[] }
  | {
      readonly status: 'error-part'
      readonly buffered: StreamPart[]
      readonly error: unknown
    }
  | { readonly status: 'thrown'; readonly buffered: StreamPart[]; readonly error: unknown }

/** 读到第一个内容分片、error 分片、流结束或流异常为止；读到的分片全部缓存，供选定后原样重放。 */
export async function probe(reader: ReadableStreamDefaultReader<StreamPart>): Promise<ProbeResult> {
  const buffered: StreamPart[] = []
  for (;;) {
    let next: ReadableStreamReadResult<StreamPart>
    try {
      next = await reader.read()
    } catch (error) {
      return { status: 'thrown', buffered, error }
    }
    if (next.done) return { status: 'done', buffered }
    buffered.push(next.value)
    if (next.value.type === 'error')
      return { status: 'error-part', buffered, error: next.value.error }
    if (!PRE_CONTENT_PARTS.has(next.value.type)) return { status: 'content', buffered }
  }
}

/** 先重放探测时读到的分片，再透传剩余部分；取消向上游传递。 */
export function replay(
  reader: ReadableStreamDefaultReader<StreamPart>,
  probed: ProbeResult,
): ReadableStream<StreamPart> {
  const buffered = [...probed.buffered]
  return new ReadableStream<StreamPart>(
    {
      // 逐个在 pull 中交出缓存：在 start 里 error() 会清空已入队的分片。
      async pull(controller) {
        const part = buffered.shift()
        if (part) {
          controller.enqueue(part)
          return
        }
        if (probed.status === 'thrown') {
          controller.error(probed.error)
          return
        }
        if (probed.status === 'done') {
          controller.close()
          return
        }
        try {
          const next = await reader.read()
          if (next.done) controller.close()
          else controller.enqueue(next.value)
        } catch (error) {
          controller.error(error)
        }
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
}
