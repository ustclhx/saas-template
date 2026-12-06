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
  status: vi.fn(),
  workspace: vi.fn(async (_ctx?: unknown): Promise<unknown> => 'workspace reached'),
}))
vi.mock('../../server/template-config.ts', () => ({ templateConfig: mocks.template }))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => options,
  notFound: () => new Error('not found'),
}))
type Middleware = (ctx: { next: () => Promise<unknown> }) => Promise<unknown>
type Recorded = {
  middleware: unknown[]
  validator?: { parse: (data: unknown) => unknown } | undefined
  handler: (ctx: unknown) => Promise<unknown>
}
// server function 构建器替身：记下中间件与处理函数，测试按框架的顺序执行
vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => ({ server: (handler: unknown) => handler }),
  createServerFn: () => {
    const recorded: Recorded = { middleware: [], handler: async () => undefined }
    const builder = {
      middleware: (list: unknown[]) => {
        recorded.middleware = list
        return builder
      },
      inputValidator: (schema: Recorded['validator']) => {
        recorded.validator = schema
        return builder
      },
      validator: () => builder,
      handler: (handler: Recorded['handler']) => {
        recorded.handler = handler
        return Object.assign(() => undefined, { recorded })
      },
    }
    return builder
  },
}))
vi.mock('@tanstack/react-start/server', () => ({
  setResponseStatus: mocks.status,
  getRequest: () => new Request('https://app.test'),
}))
vi.mock('../../server/middleware.ts', () => ({ withWorkspace: mocks.workspace }))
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
  mocks.template.billing.enabled = true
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

  /** 按框架顺序执行中间件：走到空间中间件即说明通过了文字开关 */
  async function runMiddleware(fn: { recorded: Recorded }, input?: unknown) {
    const chain = [...fn.recorded.middleware] as Middleware[]
    // 与框架一致：先按 inputValidator 校验（补默认值），再按顺序执行中间件，最后进处理函数
    const data = input === undefined ? {} : (fn.recorded.validator?.parse(input) ?? input)
    const next = async (): Promise<unknown> => {
      const middleware = chain.shift()
      if (!middleware)
        return fn.recorded.handler({ data, context: { db: {}, workspace: { id: 'w' } } })
      return middleware({ next })
    }
    return next()
  }
  const serverFunctions = async () => {
    const modules = [
      await import('./conversations.functions.ts'),
      await import('./subject-chat.functions.ts'),
    ]
    return modules.flatMap((module) =>
      Object.entries(module).filter(
        (entry): entry is [string, { recorded: Recorded }] =>
          typeof entry[1] === 'function' && 'recorded' in entry[1],
      ),
    )
  }

  // 首次加载两个服务端函数模块较慢（连带 @saas/ai 等依赖）
  it('会话管理、对象与临时上下文对话的每个服务端函数：HTTP 状态设为 404，不进空间中间件与处理函数', {
    timeout: 60_000,
  }, async () => {
    const functions = await serverFunctions()
    expect(functions.map(([name]) => name).sort()).toEqual(
      [
        'createConversation',
        'getChatMessage',
        'getConversation',
        'getFollowUps',
        'getSubjectChat',
        'getTemporarySubjectChat',
        'listConversations',
        'renameConversation',
        'setConversationArchived',
        'setMessageFeedback',
        'startSubjectConversation',
        'startTemporarySubjectConversation',
      ].sort(),
    )
    for (const [billing, text] of [
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      mocks.template.billing.enabled = billing
      mocks.template.ai.text.enabled = text
      for (const [name, fn] of functions) {
        mocks.status.mockClear()
        mocks.workspace.mockClear()
        await expect(runMiddleware(fn), name).rejects.toMatchObject({ status: 404 })
        expect(mocks.status, name).toHaveBeenCalledWith(404)
        expect(mocks.workspace, name).not.toHaveBeenCalled()
      }
    }
    mocks.template.billing.enabled = true
    mocks.template.ai.text.enabled = true
    for (const [name, fn] of functions) {
      mocks.status.mockClear()
      expect(await runMiddleware(fn), name).toBe('workspace reached')
      expect(mocks.status, name).not.toHaveBeenCalled()
    }
  })

  it('选文字模型（默认与显式 text）404，图片与视频模型照常查询', { timeout: 60_000 }, async () => {
    const { getPickerModels } = (await import('./model-picker.functions.ts')) as unknown as {
      getPickerModels: { recorded: Recorded }
    }
    const call = (kind: 'text' | 'image' | 'video') =>
      getPickerModels.recorded.handler({
        context: { db: {}, workspace: { id: 'w' } },
        data: { slug: 's', kind },
      })
    mocks.status.mockClear()
    await expect(call('text')).rejects.toMatchObject({ status: 404 })
    expect(mocks.status).toHaveBeenCalledWith(404)
    for (const kind of ['image', 'video'] as const) {
      mocks.status.mockClear()
      // 越过开关后去查模型（替身数据库会报别的错），不是 404
      await expect(call(kind)).rejects.not.toMatchObject({ status: 404 })
      expect(mocks.status).not.toHaveBeenCalled()
    }
    mocks.template.ai.text.enabled = true
    mocks.status.mockClear()
    await expect(call('text')).rejects.not.toMatchObject({ status: 404 })
    expect(mocks.status).not.toHaveBeenCalled()
  })

  it('选文字模型经完整中间件：文字关（不论计费开关）时默认与显式 text 都是 HTTP 404', {
    timeout: 60_000,
  }, async () => {
    const { getPickerModels } = (await import('./model-picker.functions.ts')) as unknown as {
      getPickerModels: { recorded: Recorded }
    }
    // 选模的文字开关在处理函数里判断：空间中间件这里放行到处理函数
    mocks.workspace.mockImplementation(async (ctx) =>
      (ctx as { next: () => Promise<unknown> }).next(),
    )
    for (const billing of [true, false]) {
      mocks.template.billing.enabled = billing
      mocks.template.ai.text.enabled = false
      for (const input of [{ slug: 's' }, { slug: 's', kind: 'text' }]) {
        mocks.status.mockClear()
        mocks.workspace.mockClear()
        await expect(
          runMiddleware(getPickerModels, input),
          JSON.stringify({ billing, input }),
        ).rejects.toMatchObject({
          status: 404,
        })
        expect(mocks.status, JSON.stringify({ billing, input })).toHaveBeenCalledWith(404)
      }
    }
    mocks.workspace.mockImplementation(async () => 'workspace reached')
  })

  it('三个对话页在文字对话关闭时按根路由的未找到处理（页面直达由 e2e ai-text-disabled.spec.ts 覆盖）', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
    for (const page of ['index.tsx', '$conversationId.tsx', 'context.tsx'])
      expect(
        read(`../../routes/app/$slug/chat/${page}`),
        `对话页 ${page} 缺少文字对话开关：beforeLoad 里 aiTextEnabled() 为 false 时 throw notFound({ routeId: rootRouteId })`,
      ).toMatch(
        /beforeLoad: \(\) => \{[\s\S]*?if \(!aiTextEnabled\(\)\) throw notFound\(\{ routeId: rootRouteId \}\)/,
      )
  })
})
