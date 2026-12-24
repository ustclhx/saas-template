import { expect, type Page, test } from '@playwright/test'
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

test('balance and turn summary show the settled numbers without a reload', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000)
  const sql = fixtureDb()
  // 持锁期间还要查询轮次状态；fixtureDb 每个客户端只有一个连接，锁另开一个
  const lockSql = fixtureDb()
  const fixture = await modelFixture(sql)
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
        await send(page, prompt)
        const button = page.getByRole('button', { name: message(action), exact: true })
        await expect(button).toBeVisible()
        await button.click()
        await expect.poll(lastStatus).toBe('completed')
        for (const tab of [page, other]) {
          await expect.poll(() => shownBalance(tab)).toBe(after)
          await expect(lastTurn(tab)).toHaveAttribute('data-agent-turn', 'completed')
        }
      })
  } finally {
    try {
      await fixture.disable()
    } finally {
      await Promise.all([sql.end(), lockSql.end()])
    }
  }
})
