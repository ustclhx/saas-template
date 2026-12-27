import { stat } from 'node:fs/promises'
import { type BrowserContext, expect, type Page, test } from '@playwright/test'
import { newId } from '@saas/shared'
import { TURNS_CHANGED_MESSAGE } from '../../../plugins/agents/src/turn-events.ts'
import templateConfig from '../../../template.config.ts'
import {
  assistant,
  modelFixture,
  newUser,
  type Sql,
  send,
  sendButton,
  serverEvents,
  serverLog,
  startChat,
  workspace,
} from './agents/helpers.ts'
import {
  ASYNC,
  MULTI_STEP,
  PARTIAL,
  PAUSE_THEN_TOOL,
  SECOND_STEP,
  SUBMITTED,
} from './agents/model.ts'
import { fixtureDb, hydrated, message, refuseDatabaseConnections } from './fixtures.ts'

// 写回对话前重新核对空间成员资格，不通过就关闭连接。

test.skip(!templateConfig.plugins.agents, 'agents plugin is disabled')

interface Scene {
  readonly sql: Sql
  readonly owner: Page
  readonly member: Page
  readonly workspaceId: string
  readonly memberId: string
  readonly userId: string
}

const post = async (page: Page, path: string, data: unknown) => {
  const response = await page.request.post(`/api/auth${path}`, {
    data,
    headers: { origin: new URL(page.url()).origin },
  })
  expect(response.status(), await response.text()).toBe(200)
}

/** 成员资格核对的各种情形；`null` 为正常成员对照 */
const CASES: Record<string, ((scene: Scene) => Promise<unknown>) | null> = {
  removed: ({ owner, workspaceId, memberId }) =>
    post(owner, '/organization/remove-member', {
      memberIdOrEmail: memberId,
      organizationId: workspaceId,
    }),
  left: ({ member, workspaceId }) =>
    post(member, '/organization/leave', { organizationId: workspaceId }),
  workspace: ({ owner, workspaceId }) => post(owner, '/deletion/workspace', { workspaceId }),
  // 对应的后台操作需要管理员二次验证，这里直接写入相同的字段
  user: async ({ sql, userId }) => {
    await sql`update "user" set banned = true, ban_reason = 'e2e' where id = ${userId}`
    await sql`delete from session where user_id = ${userId}`
  },
  account: ({ member }) => post(member, '/deletion/account', {}),
  active: null,
}

/** 打开对话并记录收到的帧；`mark` 之后的帧由 `late` 返回 */
async function openChat(context: BrowserContext) {
  const page = await context.newPage()
  const frames: string[] = []
  let from = 0
  page.on('websocket', (socket) =>
    socket.on('framereceived', ({ payload }) => void frames.push(String(payload))),
  )
  return {
    page,
    mark: () => {
      from = frames.length
    },
    late: () => frames.slice(from),
  }
}

const closed = (page: Page) => page.getByText(message('agents_connection_error'))

for (const [name, revoke] of Object.entries(CASES))
  test(`workspace membership is rechecked before writing back: ${name}`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000)
    const sql = fixtureDb()
    const fixture = await modelFixture(sql)
    const context = await browser.newContext()
    try {
      const memberPage = await context.newPage()
      const [ownerUser, memberUser] = [await newUser(page), await newUser(memberPage)]
      const userId = async (email: string) => {
        const [row] = await sql<{ id: string }[]>`select id from "user" where email = ${email}`
        if (!row) throw new Error('E2E user missing')
        return row.id
      }
      const [workspaceId, memberId] = [newId(), newId()]
      const slug = `agents-${workspaceId}`
      const memberUserId = await userId(memberUser.email)
      await sql`insert into organization (id, name, slug) values (${workspaceId}, 'Agents E2E', ${slug})`
      await sql`insert into member (id, organization_id, user_id, role) values
        (${newId()}, ${workspaceId}, ${await userId(ownerUser.email)}, 'owner'),
        (${memberId}, ${workspaceId}, ${memberUserId}, 'member')`
      await fixture.enable(workspaceId, 200)
      const offset = (await stat(serverLog)).size
      const logged = async (id: string, event: string) =>
        (await serverEvents(offset, id)).some((entry) => entry.event === event)

      const task = await openChat(context)
      const taskChat = await startChat(task.page, slug, fixture.modelId)
      const tab = await openChat(context)
      await startChat(tab.page, slug, fixture.modelId)
      const other = await openChat(context)
      await other.page.goto(tab.page.url())
      await hydrated(other.page)
      const streaming = await openChat(context)
      const streamingChat = await startChat(streaming.page, slug, fixture.modelId)

      await send(task.page, ASYNC)
      await expect(assistant(task.page).last()).toContainText(SUBMITTED)
      await expect.poll(() => logged(taskChat, 'agents.turn.end')).toBe(true)
      await send(streaming.page, PAUSE_THEN_TOOL)
      await expect(assistant(streaming.page).last()).toContainText(PARTIAL)

      const chats = { task, tab, other, streaming }
      await revoke?.({
        sql,
        owner: page,
        member: memberPage,
        workspaceId,
        memberId,
        userId: memberUserId,
      })
      for (const chat of Object.values(chats)) chat.mark()

      await sql`update ai_task set status = 'succeeded', finished_at = now(),
        output = ${sql.json({ files: [{ id: newId(), mime: 'image/png' }] })}
        where workspace_id = ${workspaceId} and status = 'running'`
      await send(tab.page, 'hello')
      // 实例随后清空，没有后续事件可等
      if (name === 'account') await page.waitForTimeout(8_000)
      else {
        const poll = { timeout: 40_000 }
        await expect.poll(() => logged(streamingChat, 'agents.turn.end'), poll).toBe(true)
        await expect.poll(() => logged(taskChat, 'agents.task.results'), poll).toBe(true)
        await page.waitForTimeout(1_000)
      }

      const sawSecondStep = streaming.late().some((frame) => frame.includes('second step'))
      if (!revoke) {
        expect(task.late().some((frame) => frame.includes('succeeded'))).toBe(true)
        expect(other.late().some((frame) => frame.includes('hello'))).toBe(true)
        expect(sawSecondStep).toBe(true)
        await expect(assistant(streaming.page).last()).toContainText(SECOND_STEP)
        for (const chat of Object.values(chats)) await expect(closed(chat.page)).toHaveCount(0)
        return
      }
      expect.soft(task.late(), 'task').toEqual([])
      expect.soft(other.late(), 'other').toEqual([])
      expect.soft(sawSecondStep, 'streaming').toBe(false)
      // 实例清空时的断开由 SDK 发出，页面不显示这条提示
      if (name === 'account') return
      for (const [key, chat] of Object.entries(chats))
        await expect.soft(closed(chat.page), key).toBeVisible()
    } finally {
      try {
        await context.close()
        await fixture.disable()
      } finally {
        await sql.end()
      }
    }
  })

test('a conversation reuses its database connections and releases them when idle', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const sql = fixtureDb()
  const fixture = await modelFixture(sql)
  // 含站点请求短暂占用的连接，不含本用例自己的这一条
  const connections = async () => {
    const [row] = await sql<{ count: number }[]>`select count(*)::int as count from pg_stat_activity
      where datname = current_database() and usename = current_user and pid <> pg_backend_pid()`
    return row?.count ?? 0
  }
  try {
    const { slug } = await newUser(page)
    await fixture.enable(await workspace(sql, slug), 100)
    const id = await startChat(page, slug, fixture.modelId)
    const offset = (await stat(serverLog)).size
    const ends = async () =>
      (await serverEvents(offset, id)).filter(({ event }) => event === 'agents.turn.end').length
    let peak = 0
    for (let turn = 1; turn <= 5; turn++) {
      await send(page, MULTI_STEP)
      await expect.poll(ends, { timeout: 30_000 }).toBe(turn)
      peak = Math.max(peak, await connections())
      await expect(sendButton(page)).toBeVisible()
    }
    // 一个对话最多 5 条（createDb 的上限），其余是站点请求；每次查库都新开连接时 5 轮会超过 30 条
    expect(peak).toBeLessThanOrEqual(12)
    // 页面仍打开，对话空闲后不留数据库连接
    await expect.poll(connections, { timeout: 30_000 }).toBe(0)
  } finally {
    try {
      await fixture.disable()
    } finally {
      await sql.end()
    }
  }
})

test('an active member reconnects after the membership check could not reach the database', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const sql = fixtureDb()
  const fixture = await modelFixture(sql)
  let restore: (() => Promise<void>) | undefined
  let sockets = 0
  let settled = false
  page.on('websocket', (socket) => {
    if (!socket.url().includes('/agents/')) return
    sockets += 1
    socket.on('framereceived', ({ payload }) => {
      if (payload === TURNS_CHANGED_MESSAGE) settled = true
    })
  })
  try {
    const { slug } = await newUser(page)
    await fixture.enable(await workspace(sql, slug), 100)
    await startChat(page, slug, fixture.modelId)
    await send(page, ASYNC)
    await expect(assistant(page).last()).toContainText(SUBMITTED)
    // 回复显示后本轮还要核对一次才发通知：等到通知再断库，否则断开连接的可能是这次收尾，不是下面这条消息
    await expect.poll(() => settled).toBe(true)
    const before = sockets
    restore = await refuseDatabaseConnections()
    await send(page, 'hello')
    await expect.poll(() => sockets, { timeout: 30_000 }).toBeGreaterThan(before)
    await expect(closed(page)).toHaveCount(0)
    await restore()
    restore = undefined
    // 不刷新页面，自动重连后接着用
    await expect(sendButton(page)).toBeVisible({ timeout: 30_000 })
    await expect(assistant(page).last()).toContainText(SUBMITTED)
    await send(page, ASYNC)
    await expect(assistant(page)).toHaveCount(2, { timeout: 30_000 })
    await expect(assistant(page).last()).toContainText(SUBMITTED)
  } finally {
    try {
      await restore?.()
      await fixture.disable()
    } finally {
      await sql.end()
    }
  }
})
