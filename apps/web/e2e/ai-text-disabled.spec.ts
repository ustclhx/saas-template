import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { newId } from '@saas/shared'
import templateConfig from '../../../template.config.ts'
import { slugOf } from './chat-fixtures.ts'
import { hydrated, message, register, simulateClientIp } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 文字对话关闭（template.config.ts ai.text.enabled=false）时是真关：登录用户直接访问对话页面、
// 调用发送与停止接口都按不存在处理（404），导航里也没有对话入口。开启文字对话的项目跳过本文件，
// 对话本身由 ai-chat.spec.ts 等覆盖。
test.skip(
  templateConfig.ai.text.enabled || !templateConfig.billing.enabled,
  'ai.text is enabled, or billing is off (the chat pages and APIs never exist then)',
)

test.beforeEach(async ({ page }) => {
  await simulateClientIp(page)
  await stubTurnstile(page)
})

test('logged-in users get 404 for chat pages and chat APIs', async ({ page }) => {
  await register(page, `chat-off-${randomUUID()}@example.com`)
  const slug = slugOf(page)
  await expect(page.getByRole('link', { name: 'Chat', exact: true })).toHaveCount(0)

  for (const path of [
    `/app/${slug}/chat`,
    `/app/${slug}/chat/${newId()}`,
    `/app/${slug}/chat/context?token=anything`,
  ]) {
    const response = await page.goto(path)
    expect(response?.status(), path).toBe(404)
    // 用根路由的未找到页，不能显示成「空间不存在」
    await expect(page.getByText(message('app_workspace_not_found'))).toHaveCount(0)
  }

  // 同源请求带登录 Cookie；空对象足以区分「进入业务校验（400）」与「入口不存在（404）」
  for (const path of [
    '/api/ai/chat',
    '/api/ai/chat/stop',
    `/api/ai/chat/${newId()}/stop`,
    '/api/v1/chat/completions',
  ]) {
    const response = await page.request.post(path, { data: {} })
    expect(response.status(), path).toBe(404)
  }
})

// 页面内部调用的 server function（会话管理、对象 / 临时上下文对话、评分、追问、文字选模）：
// 在已登录的页面里按前端的方式调用（开发服务器按源码路径加载同一个客户端存根），
// 断言每次 /_serverFn/ 请求的 HTTP 状态都是 404，而不是 200 里带错误。
test('server functions used by chat pages respond with HTTP 404', async ({ page }) => {
  test.setTimeout(90_000)
  await register(page, `chat-off-fn-${randomUUID()}@example.com`)
  const slug = slugOf(page)
  await hydrated(page)
  // 只记 features/ai 下的函数（页面自己还会轮询通知等其他 server function）；地址里的函数 id 是 base64 的 {file, export}
  const statuses: Record<string, number> = {}
  page.on('response', (response) => {
    const id = new URL(response.url()).pathname.match(/^\/_serverFn\/([^/]+)/)?.[1]
    if (!id) return
    const fn = JSON.parse(Buffer.from(id, 'base64url').toString()) as {
      file: string
      export: string
    }
    if (fn.file.startsWith('/src/features/ai/'))
      statuses[fn.export.replace(/_createServerFn_handler$/, '')] = response.status()
  })
  const results = await page.evaluate(
    async ({ slug, id }) => {
      // 浏览器里按开发服务器的源码路径加载，不经 TypeScript 解析
      const load = (path: string) => import(path)
      const conversations = await load('/src/features/ai/conversations.functions.ts')
      const subject = await load('/src/features/ai/subject-chat.functions.ts')
      const picker = await load('/src/features/ai/model-picker.functions.ts')
      const ref = { type: 'doc', id: 'x' }
      const calls: [string, () => Promise<unknown>][] = [
        ['listConversations', () => conversations.listConversations({ data: { slug } })],
        [
          'getConversation',
          () => conversations.getConversation({ data: { slug, conversationId: id } }),
        ],
        ['getChatMessage', () => conversations.getChatMessage({ data: { slug, messageId: id } })],
        ['createConversation', () => conversations.createConversation({ data: { slug } })],
        [
          'renameConversation',
          () =>
            conversations.renameConversation({ data: { slug, conversationId: id, title: 'x' } }),
        ],
        [
          'setConversationArchived',
          () =>
            conversations.setConversationArchived({
              data: { slug, conversationId: id, archived: true },
            }),
        ],
        ['getSubjectChat', () => subject.getSubjectChat({ data: { slug, subject: ref } })],
        [
          'startSubjectConversation',
          () => subject.startSubjectConversation({ data: { slug, subject: ref } }),
        ],
        [
          'getTemporarySubjectChat',
          () => subject.getTemporarySubjectChat({ data: { slug, token: 'x' } }),
        ],
        [
          'startTemporarySubjectConversation',
          () => subject.startTemporarySubjectConversation({ data: { slug, token: 'x' } }),
        ],
        [
          'setMessageFeedback',
          () => subject.setMessageFeedback({ data: { slug, messageId: id, rating: 'up' } }),
        ],
        ['getFollowUps', () => subject.getFollowUps({ data: { slug, messageId: id } })],
        ['getPickerModels(text)', () => picker.getPickerModels({ data: { slug, kind: 'text' } })],
      ]
      const out: { name: string; rejected: boolean }[] = []
      for (const [name, call] of calls)
        out.push({
          name,
          rejected: await call().then(
            () => false,
            () => true,
          ),
        })
      return out
    },
    { slug, id: newId() },
  )
  expect(results.filter((result) => !result.rejected)).toEqual([])
  const names = results.map((result) => result.name.replace(/\(.*\)$/, ''))
  await expect.poll(() => Object.keys(statuses).length).toBe(names.length)
  expect(statuses).toEqual(Object.fromEntries(names.map((name) => [name, 404])))
})
