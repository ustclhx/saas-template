import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// 文字对话关闭（ai.text.enabled = false）时，站内对话、停止、会话管理、上下文对话、选文字模型和公开补全接口
// 都不能进入业务处理，统一 404（MemeWhirl #3 审查：路由只看计费开关，关掉文字对话后仍可直达）。

const mocks = vi.hoisted(() => ({
  template: {
    billing: { enabled: true },
    credits: { enabled: true },
    ai: { text: { enabled: false } },
    features: { publicApi: true },
  },
  handled: vi.fn(() => new Response('handled')),
}))
vi.mock('../../server/template-config.ts', () => ({ templateConfig: mocks.template }))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => options,
}))
vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => ({ server: (handler: unknown) => handler }),
}))
vi.mock('./chat.ts', () => ({
  handleChatRequest: mocks.handled,
  handleChatRequestStopRequest: mocks.handled,
  handleChatStopRequest: mocks.handled,
}))
vi.mock('../api-keys/completions.ts', () => ({ handleCompletions: mocks.handled }))
vi.mock('./runtime.ts', () => ({ getAiHttpDeps: () => ({}) }))
vi.mock('../../server/runtime.ts', () => ({ getWebRuntime: () => ({}) }))

type Handler = (ctx: { request: Request; params: Record<string, string> }) => Promise<Response>
const routes = {
  '/api/ai/chat': () => import('../../routes/api/ai/chat.ts'),
  '/api/ai/chat/stop': () => import('../../routes/api/ai/chat.stop.ts'),
  '/api/ai/chat/$messageId/stop': () => import('../../routes/api/ai/chat.$messageId.stop.ts'),
  '/api/v1/chat/completions': () => import('../../routes/api/v1/chat/completions.ts'),
}
async function post(path: keyof typeof routes) {
  const { Route } = (await routes[path]()) as unknown as {
    Route: { server: { handlers: { POST: Handler } } }
  }
  return Route.server.handlers.POST({
    request: new Request(`https://app.test${path}`, { method: 'POST', body: '{}' }),
    params: { messageId: 'm' },
  })
}

beforeEach(() => {
  mocks.handled.mockClear()
  mocks.template.ai.text.enabled = false
})

describe('文字对话关闭', () => {
  it('站内对话、两个停止接口与公开补全接口返回 404，不进业务处理', async () => {
    for (const path of Object.keys(routes) as (keyof typeof routes)[]) {
      const response = await post(path)
      expect(response.status, path).toBe(404)
    }
    expect(mocks.handled).not.toHaveBeenCalled()
  })

  it('开启时照常进入业务处理', async () => {
    mocks.template.ai.text.enabled = true
    for (const path of Object.keys(routes) as (keyof typeof routes)[])
      expect((await post(path)).status, path).toBe(200)
    expect(mocks.handled).toHaveBeenCalledTimes(Object.keys(routes).length)
  })

  it('对话相关的服务端函数、对话页与选文字模型都带文字对话开关', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
    for (const file of ['./conversations.functions.ts', './subject-chat.functions.ts']) {
      const fns = read(file).split('createServerFn(').slice(1)
      expect(fns.length, file).toBeGreaterThan(0)
      for (const [index, fn] of fns.entries())
        expect(
          fn.slice(0, fn.indexOf('.handler(')),
          `${file} 第 ${index + 1} 个服务端函数缺少 withAiText：文字对话关闭时必须 404（server/feature-gates.ts）`,
        ).toContain('withAiText')
    }
    for (const page of ['index.tsx', '$conversationId.tsx', 'context.tsx'])
      expect(
        read(`../../routes/app/$slug/chat/${page}`),
        `对话页 ${page} 缺少文字对话开关：在 beforeLoad 里 templateConfig.ai.text.enabled 为 false 时 throw notFound()`,
      ).toContain('templateConfig.ai.text.enabled) throw notFound()')
    expect(read('./model-picker.functions.ts')).toContain(
      "if (data.kind === 'text') requireFeature('aiText')",
    )
    expect(read('./chat.ts')).toContain("requireFeature('aiText')")
  })
})
