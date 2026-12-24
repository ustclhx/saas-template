import { expect, type Page, test } from '@playwright/test'
import type { CreditHold, Database } from '@saas/db'
import { drizzle } from 'drizzle-orm/postgres-js'
import { agentTurnHoldSweeper } from '../../../plugins/agents/src/core/sweeper.ts'
import { TURNS_CHANGED_MESSAGE } from '../../../plugins/agents/src/turn-events.ts'
import templateConfig from '../../../template.config.ts'
import {
  assistant,
  modelFixture,
  newUser,
  send,
  shownBalance,
  startChat,
  workspace,
} from './agents/helpers.ts'
import { APPROVE, DENY, PARTIAL, SINGLE_STEP, STOP, TAIL } from './agents/model.ts'
import { fixtureDb, hydrated, message } from './fixtures.ts'

// 一轮结束后无需刷新页面，余额与本轮摘要就是结算后的数。
// 用例持有空间积分锁，让结算必然晚于页面收到「回复结束」，复现线上偶发的先后顺序。

test.skip(!templateConfig.plugins.agents, 'agents plugin is disabled')

const lastTurn = (page: Page) => assistant(page).last().locator('[data-agent-turn]')
const stopButton = (page: Page) =>
  page.getByRole('button', { name: message('chat_ui_stop'), exact: true })

/** 页面收到的「请重新读取」通知数；须在打开对话之前调用 */
function countNotices(page: Page) {
  let count = 0
  page.on('websocket', (socket) =>
    socket.on('framereceived', ({ payload }) => {
      if (payload === TURNS_CHANGED_MESSAGE) count += 1
    }),
  )
  return () => count
}

test('balance and turn summary show the settled numbers without a reload', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000)
  const sql = fixtureDb()
  // 持锁期间还要查询轮次状态；fixtureDb 每个客户端只有一个连接，锁另开一个
  const lockSql = fixtureDb()
  const fixture = await modelFixture(sql)
  const notices = countNotices(page)
  try {
    const owner = await newUser(page)
    const workspaceId = await workspace(sql, owner.slug)
    await fixture.enable(workspaceId, 100)
    const id = await startChat(page, owner.slug, fixture.modelId)
    const lastStatus = async () =>
      (
        await sql<{ status: string }[]>`
          select status from ai_agent_turn where conversation_id = ${id} order by id desc limit 1`
      )[0]?.status

    /** 持有空间积分锁期间执行 `during`：结算等锁，页面先收到回复结束 */
    const settleLate = (during: () => Promise<void>) =>
      lockSql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${`credits:${workspaceId}`}, 0))`
        await during()
        await expect(stopButton(page)).toHaveCount(0)
        // 留出页面在结算前取数的时间
        await page.waitForTimeout(2_000)
        expect(await lastStatus()).toBe('running')
      })

    const other = await context.newPage()
    await other.goto(page.url())
    await hydrated(other)
    await expect.poll(() => shownBalance(other), { timeout: 30_000 }).toBe(100)

    await test.step('Single-step reply, on both open tabs', async () => {
      await send(page, SINGLE_STEP)
      await expect(assistant(page)).toHaveCount(1)
      await expect(assistant(page).last()).toContainText(PARTIAL)
      await settleLate(() =>
        expect(assistant(page).last()).toContainText(TAIL, { timeout: 15_000 }),
      )
      for (const tab of [page, other]) {
        await expect.poll(() => shownBalance(tab)).toBe(98)
        await expect(lastTurn(tab)).toHaveAttribute('data-agent-turn', 'completed')
      }
    })

    await test.step('Stopped reply', async () => {
      await send(page, STOP)
      await expect(assistant(page)).toHaveCount(2)
      await expect(assistant(page).last()).toContainText(PARTIAL)
      await settleLate(() => stopButton(page).click())
      // 只有已完成的第一步计费
      await expect.poll(lastStatus).toBe('stopped')
      for (const tab of [page, other]) {
        await expect.poll(() => shownBalance(tab)).toBe(96)
        await expect(lastTurn(tab)).toHaveAttribute('data-agent-turn', 'stopped')
      }
    })

    for (const [prompt, action, after] of [
      [APPROVE, 'agents_approval_approve', 92],
      [DENY, 'agents_approval_deny', 88],
    ] as const)
      await test.step(`Continue after approval: ${prompt}`, async () => {
        const before = notices()
        await send(page, prompt)
        const button = page.getByRole('button', { name: message(action), exact: true })
        await expect(button).toBeVisible()
        await button.click()
        await expect.poll(lastStatus).toBe('completed')
        for (const tab of [page, other]) {
          await expect.poll(() => shownBalance(tab)).toBe(after)
          await expect(lastTurn(tab)).toHaveAttribute('data-agent-turn', 'completed')
        }
        // 停在等待确认时预扣还在，不通知；只有结算后的一次
        expect(notices()).toBe(before + 1)
      })
  } finally {
    try {
      await fixture.disable()
    } finally {
      await Promise.all([sql.end(), lockSql.end()])
    }
  }
})

test('a rolled back settlement sends no notice; the page catches up when it returns to the foreground', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const sql = fixtureDb()
  const lockSql = fixtureDb()
  const db = drizzle(fixtureDb()) as Database
  const fixture = await modelFixture(sql)
  const notices = countNotices(page)
  try {
    const owner = await newUser(page)
    const workspaceId = await workspace(sql, owner.slug)
    await fixture.enable(workspaceId, 100)
    const id = await startChat(page, owner.slug, fixture.modelId)
    const turn = async () =>
      (
        await sql<{ status: string; hold_id: string }[]>`
          select status, hold_id from ai_agent_turn where conversation_id = ${id}`
      )[0]

    await send(page, SINGLE_STEP)
    await expect(assistant(page).last()).toContainText(PARTIAL)
    await lockSql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`credits:${workspaceId}`}, 0))`
      // 只取消被这把锁挡住的结算语句：事务报错回滚，等同于结算时数据库出错
      const [holder] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`
      const waiters = () =>
        sql<{ pid: number }[]>`select pid from pg_stat_activity
          where ${holder?.pid ?? 0}::int = any(pg_blocking_pids(pid))`
      await expect.poll(async () => (await waiters()).length, { timeout: 20_000 }).toBe(1)
      const [waiter] = await waiters()
      const [cancel] = await sql<{ canceled: boolean }[]>`
        select pg_cancel_backend(${waiter?.pid ?? 0}::int) as canceled`
      expect(cancel?.canceled).toBe(true)
    })
    await expect(stopButton(page)).toHaveCount(0)
    // 退避重试读到的仍是预扣后的余额；没有任何通知
    await expect.poll(() => shownBalance(page), { timeout: 15_000 }).toBe(84)
    expect((await turn())?.status).toBe('running')
    expect(notices()).toBe(0)

    // 后台清理按检查点结算；它不通知实例，已打开的页面保持原样
    const [hold] = await sql<{ id: string; workspaceId: string }[]>`
      select id, workspace_id as "workspaceId" from credit_hold
      where id = ${(await turn())?.hold_id ?? ''}`
    await db.transaction((tx) =>
      agentTurnHoldSweeper({
        overage: templateConfig.billing.overage,
        failedReplyRefund: templateConfig.ai.text.failedReplyRefund,
      })({ db, tx, hold: hold as unknown as CreditHold }),
    )
    expect((await turn())?.status).toBe('expired')
    expect(await shownBalance(page)).toBe(84)

    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect.poll(() => shownBalance(page), { timeout: 15_000 }).toBe(98)
    await expect(lastTurn(page)).toHaveAttribute('data-agent-turn', 'expired')
    expect(notices()).toBe(0)
  } finally {
    try {
      await fixture.disable()
    } finally {
      await Promise.all([sql.end(), lockSql.end(), db.$client.end()])
    }
  }
})
