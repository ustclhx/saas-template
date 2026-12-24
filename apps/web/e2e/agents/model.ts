import type { LanguageModel } from 'ai'
import { APPROVAL_TOOL, ASYNC_TOOL } from './project.ts'

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>
type CallOptions = Parameters<Model['doStream']>[0]
type StreamPart =
  Awaited<ReturnType<Model['doStream']>>['stream'] extends ReadableStream<infer Part> ? Part : never

export const MULTI_STEP = 'Run both workspace tools'
export const APPROVE = 'Approve the fixture note'
export const DENY = 'Deny the fixture note'
export const STOP = 'Stop the long reply'
export const RESUME = 'Resume the long reply'
export const ASYNC = 'Submit the fixture task'
/** 不调用工具的单步回复：先流出一段，停 5 秒再结束，用例据此在结束前锁住结算 */
export const SINGLE_STEP = 'Answer in a single step'
/** 第一步流出一段、停 5 秒后调用工具，第二步再回复 */
export const PAUSE_THEN_TOOL = 'Pause and then use a tool'
export const SECOND_STEP = 'The second step has replied.'
export const SUBMITTED = 'The fixture task was submitted.'
export const PARTIAL = 'The reply is still streaming.'
export const TAIL = 'The reply finished after reconnect.'

function finish(toolCall: boolean): StreamPart {
  return {
    type: 'finish',
    usage: {
      inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 10, text: 10, reasoning: undefined },
    },
    finishReason: { unified: toolCall ? 'tool-calls' : 'stop', raw: undefined },
  }
}

function currentTurn(prompt: CallOptions['prompt']) {
  const userIndex = prompt.findLastIndex((message) => message.role === 'user')
  const user = prompt[userIndex]
  const text =
    user?.role === 'user'
      ? user.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
      : ''
  const results = prompt
    .slice(userIndex + 1)
    .flatMap((message) =>
      message.role === 'tool' ? message.content.filter((part) => part.type === 'tool-result') : [],
    )
  return { text, results }
}

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    if (signal?.aborted) done()
    else signal?.addEventListener('abort', done, { once: true })
  })
}

export const model: Model = {
  specificationVersion: 'v4',
  provider: 'agents-e2e',
  modelId: 'agents-e2e',
  supportedUrls: {},
  doGenerate: () => Promise.reject(new Error('Agents e2e model only supports streaming')),
  async doStream({ prompt, abortSignal, tools }) {
    const { text, results } = currentTurn(prompt)
    const toolName =
      text === MULTI_STEP
        ? ['current_time', 'list_workspace_files'][results.length]
        : text === STOP && results.length === 0
          ? 'current_time'
          : (text === APPROVE || text === DENY) && results.length === 0
            ? APPROVAL_TOOL
            : text === ASYNC && results.length === 0
              ? ASYNC_TOOL
              : text === PAUSE_THEN_TOOL && results.length === 0
                ? 'current_time'
                : undefined
    if (toolName && !tools?.some((tool) => tool.name === toolName))
      throw new Error(`Missing fixture tool: ${toolName}`)

    const reply = (() => {
      if (text === MULTI_STEP) return 'Both workspace tools returned results.'
      if (text === ASYNC) return SUBMITTED
      if (text === PAUSE_THEN_TOOL) return SECOND_STEP
      if (text === STOP || text === RESUME || text === SINGLE_STEP) return PARTIAL
      const output = results.at(-1)?.output
      // AI SDK 在供应商调用边界把拒绝结果转为 error-text。
      if (output?.type === 'error-text' && output.value === 'Tool call execution denied.')
        return 'The tool was denied.'
      if (output?.type === 'json' && JSON.stringify(output.value).includes('savedNote'))
        return 'The approved tool returned the note.'
      return 'Unexpected scripted model input.'
    })()

    const stream = new ReadableStream<StreamPart>({
      async start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] })
        if (toolName) {
          if (text === PAUSE_THEN_TOOL) {
            controller.enqueue({ type: 'text-start', id: 'reply' })
            controller.enqueue({ type: 'text-delta', id: 'reply', delta: PARTIAL })
            await pause(5_000, abortSignal)
            if (abortSignal?.aborted) return
            controller.enqueue({ type: 'text-end', id: 'reply' })
          }
          controller.enqueue({
            type: 'tool-call',
            toolCallId: crypto.randomUUID(),
            toolName,
            input: JSON.stringify(toolName === APPROVAL_TOOL ? { note: text } : {}),
          })
        } else {
          controller.enqueue({ type: 'text-start', id: 'reply' })
          controller.enqueue({ type: 'text-delta', id: 'reply', delta: reply })
          if (text === STOP || text === RESUME || text === SINGLE_STEP) {
            await pause(text === SINGLE_STEP ? 5_000 : 30_000, abortSignal)
            if (abortSignal?.aborted) return
            controller.enqueue({ type: 'text-delta', id: 'reply', delta: ` ${TAIL}` })
          }
          controller.enqueue({ type: 'text-end', id: 'reply' })
        }
        controller.enqueue(finish(Boolean(toolName)))
        controller.close()
      },
    })
    return { stream }
  },
}
