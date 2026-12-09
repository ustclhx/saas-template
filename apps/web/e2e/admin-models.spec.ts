import { createHash, randomUUID } from 'node:crypto'
import { expect, type Route, test } from '@playwright/test'
import {
  adminMessage,
  fixtureDb,
  grantStepUp,
  hydrated,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { chooseOption } from './select.ts'
import { stubTurnstile } from './turnstile.ts'

test('model administration is hidden from non-admins', async ({ page }) => {
  await page.goto('/admin/models')
  await expect(page.getByRole('heading', { name: adminMessage('admin_ai_models') })).toHaveCount(0)
})

test('platform admin can create, edit, disable and enable a model', async ({ page }) => {
  // 新建、编辑、复制各在自己的页面，冷启动的 dev 服务首次编译这些路由较慢
  test.setTimeout(120_000)
  const sql = fixtureDb()
  const email = `admin-models-${randomUUID()}@example.com`
  const key = `e2e-${randomUUID().slice(0, 8)}`
  try {
    await simulateClientIp(page)
    await stubTurnstile(page)
    await register(page, email)
    const [account] = await sql`select id from "user" where email=${email}`
    if (!account) throw new Error('Missing account fixture')
    await sql`update "user" set role='admin' where id=${account.id}`
    await grantStepUp(sql, account.id)

    await page.goto('/admin/models')
    await hydrated(page)
    await expect(page.getByRole('heading', { name: adminMessage('admin_ai_models') })).toBeVisible()
    // 类型筛选默认「全部」
    await expect(
      page.getByRole('combobox', { name: adminMessage('admin_model_type'), exact: true }),
    ).toHaveText(adminMessage('admin_all'))
    // 列表页只有表格，新建模型单独一页
    await page.getByRole('link', { name: 'New model', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/models\/new$/)
    const form = page.getByRole('article', { name: 'New model' })
    await expect(form).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 })
    // template.config.ts 中文本模型默认按 token 计费
    const pricingMode = form.getByRole('combobox', { name: 'Pricing mode', exact: true })
    await expect(pricingMode).toHaveText('Per token')

    // 页面水合前的操作不会进入 React 状态：重复切换直到按次字段出现
    await expect
      .poll(async () => {
        await chooseOption(pricingMode, 'Per call')
        return form.getByLabel('Credits per call').isVisible()
      })
      .toBe(true)
    // 「默认」用占位值表示，保存时仍省略 chargeOn（见下方 pricing 断言）
    await expect(form.getByRole('combobox', { name: 'Charge on', exact: true })).toHaveText(
      'Default',
    )
    await form.getByLabel('Key').fill(key)
    await form.getByLabel('Provider', { exact: true }).fill('openai')
    await form.getByLabel('Provider model ID').fill('gpt-fixture')
    await form.getByLabel('Credits per call').fill('2')
    await form.getByRole('button', { name: 'Create model' }).click()
    await expect(form.getByRole('status')).toContainText('token limits')
    expect(await sql`select id from ai_model where key=${key}`).toHaveLength(0)

    await form.getByLabel('Max input tokens').fill('8000')
    await form.getByLabel('Max output tokens').fill('2000')
    await form.getByLabel('Parameters schema (JSON)', { exact: true }).fill('{')
    await form.getByRole('button', { name: 'Create model' }).click()
    await expect(form.getByRole('status')).toContainText(/JSON/i)
    await form
      .getByLabel('Parameters schema (JSON)', { exact: true })
      .fill(JSON.stringify({ 'x-text': { tokensPerChar: 0 } }))
    await form.getByRole('button', { name: 'Create model' }).click()
    await expect(form.getByRole('status')).toContainText(/tokensPerChar|x-text/i)
    expect(await sql`select id from ai_model where key=${key}`).toHaveLength(0)
    expect(
      await sql`select id from audit_log where actor_user_id=${account.id} and target_type='ai_model'`,
    ).toHaveLength(0)

    const initialSchema = { 'x-text': { tokensPerChar: 1.5, maxOutputTokens: 2000 } }
    await form
      .getByLabel('Parameters schema (JSON)', { exact: true })
      .fill(JSON.stringify(initialSchema))
    await form.getByRole('button', { name: 'Create model' }).click()
    // 保存后回到列表，点表格里的 key 进编辑页
    await expect(page).toHaveURL(/\/admin\/models\?/)
    await page
      .getByRole('table', { name: adminMessage('admin_ai_models') })
      .getByRole('link', { name: key })
      .click()
    const card = page.getByRole('article', { name: `Model ${key}` })
    await expect(card).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 })
    const title = page.getByRole('heading', { name: new RegExp(`^Model ${key}`) })

    const [created] = await sql`select params_schema from ai_model where key=${key}`
    expect(created?.params_schema).toEqual(initialSchema)
    // 篡改已通过浏览器校验的请求，确认服务端同样拒绝且不写库或审计。
    const validJson = JSON.stringify(initialSchema)
    let tampered = false
    const tamper = async (route: Route) => {
      const body = route.request().postData()
      if (route.request().method() !== 'POST' || !body) {
        await route.continue()
        return
      }
      // Seroval 对字符串额外转义；按参数名定位编码节点，不依赖转义后的文本。
      const wire = JSON.parse(body)
      const props = wire.t.p.v[0].p
      const index = props.k.indexOf('paramsSchema')
      if (index === -1) {
        await route.continue()
        return
      }
      props.v[index].s = '{'
      tampered = true
      await route.continue({ postData: JSON.stringify(wire) })
    }
    await card.getByLabel('Parameters schema (JSON)', { exact: true }).fill(validJson)
    await page.route('**/_serverFn/**', tamper)
    await card.getByRole('button', { name: 'Save changes' }).click()
    await expect(card.getByRole('status')).toContainText(/JSON/i)
    await page.unroute('**/_serverFn/**', tamper)
    expect(tampered).toBe(true)
    const [rejected] = await sql`select params_schema from ai_model where key=${key}`
    expect(rejected?.params_schema).toEqual(initialSchema)
    expect(
      await sql`select id from audit_log where actor_user_id=${account.id} and target_type='ai_model'`,
    ).toHaveLength(1)

    const editedSchema = { 'x-text': { tokensPerChar: 2, maxOutputTokens: 1800 } }
    await card
      .getByLabel('Parameters schema (JSON)', { exact: true })
      .fill(JSON.stringify(editedSchema))
    await card.getByLabel('Credits per call').fill('3')
    await card.getByRole('button', { name: 'Save changes' }).click()
    await expect(page).toHaveURL(/\/admin\/models\?/)
    const [saved] =
      await sql`select id, pricing, params_schema, enabled from ai_model where key=${key}`
    expect(saved).toMatchObject({
      enabled: true,
      params_schema: editedSchema,
      pricing: { mode: 'per_call', credits: 3, limits: { maxInputTokens: 8000 } },
    })
    expect(saved?.pricing).not.toHaveProperty('chargeOn')

    await page.goto(`/admin/models/${saved?.id}`)
    await hydrated(page)
    await expect(card).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 })
    await card.getByRole('button', { name: 'Disable' }).click()
    await expect(card.getByRole('status')).toHaveText(adminMessage('admin_model_disabled_status'))
    await expect(title).toContainText('(disabled)')
    await card.getByRole('button', { name: 'Enable' }).click()
    await expect(card.getByRole('button', { name: 'Disable' })).toBeVisible()

    const audits =
      await sql`select action, meta from audit_log where target_type='ai_model' and target_id=${String(saved?.id)} order by id`
    expect(audits.map((row) => row.action)).toEqual([
      'ai.model_created',
      'ai.model_updated',
      'ai.model_disabled',
      'ai.model_enabled',
    ])
    const hash = (schema: unknown) =>
      createHash('sha256').update(JSON.stringify(schema)).digest('hex')
    expect(audits.find((row) => row.action === 'ai.model_created')?.meta.paramsSchema).toEqual({
      before: null,
      after: hash(created?.params_schema),
    })
    expect(audits.find((row) => row.action === 'ai.model_updated')?.meta).toMatchObject({
      paramsSchema: { before: hash(created?.params_schema), after: hash(saved?.params_schema) },
      oldPricing: {
        mode: 'per_call',
        credits: 2,
        limits: { maxInputTokens: 8000, maxOutputTokens: 2000 },
      },
      newPricing: {
        mode: 'per_call',
        credits: 3,
        limits: { maxInputTokens: 8000, maxOutputTokens: 2000 },
      },
    })

    // 复制拥有自己的参数草稿，不改变来源模型的已保存 schema。
    const copiedSchema = { 'x-text': { tokensPerChar: 3, maxOutputTokens: 1600 } }
    await card
      .getByLabel('Copy parameters schema (JSON)', { exact: true })
      .fill(JSON.stringify(copiedSchema))
    await card.getByLabel(adminMessage('admin_copy_key')).fill(`${key}-copy`)
    await card.getByRole('button', { name: 'Copy model', exact: true }).click()
    // 复制后打开副本的编辑页
    const copy = page.getByRole('article', { name: `Model ${key}-copy` })
    await expect(copy).toBeVisible()
    await expect(
      page.getByRole('heading', { name: new RegExp(`^Model ${key}-copy`) }),
    ).toContainText('(disabled)')
    const [cloned] =
      await sql`select id, pricing, params_schema, provider_model_id from ai_model where key=${`${key}-copy`}`
    expect(cloned).toMatchObject({
      pricing: saved?.pricing,
      params_schema: copiedSchema,
      provider_model_id: 'gpt-fixture',
    })
    const [copyAudit] =
      await sql`select meta from audit_log where action='ai.model_copied' and target_id=${String(cloned?.id)}`
    expect(copyAudit?.meta).toMatchObject({
      sourceId: saved?.id,
      sourceKey: key,
      paramsSchema: { before: hash(saved?.params_schema), after: hash(cloned?.params_schema) },
    })
    expect(JSON.stringify([...audits, copyAudit])).not.toContain('tokensPerChar')
    const [sourceAfterCopy] = await sql`select params_schema from ai_model where key=${key}`
    expect(sourceAfterCopy?.params_schema).toEqual(editedSchema)

    // DataTable 筛选下拉为 @saas/ui Select（add-ui-design-system 4.2）
    await page.getByRole('link', { name: adminMessage('admin_back_to_models') }).click()
    const table = page.getByRole('table', { name: adminMessage('admin_ai_models') })
    await expect(table.getByRole('link', { name: key, exact: true })).toBeVisible()
    await chooseOption(
      page.getByRole('combobox', { name: adminMessage('admin_model_type'), exact: true }),
      'Image',
    )
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(page).toHaveURL(/kind=image/)
    await expect(table.getByRole('link', { name: key, exact: true })).toHaveCount(0)
    await chooseOption(
      page.getByRole('combobox', { name: adminMessage('admin_model_type'), exact: true }),
      'Text',
    )
    await chooseOption(
      page.getByRole('combobox', { name: 'Order models', exact: true }),
      'Key descending',
    )
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(table.getByRole('link', { name: `${key}-copy`, exact: true })).toBeVisible()
    const keys = await table.getByRole('link').allTextContents()
    expect(keys).toEqual([...keys].sort().reverse())
  } finally {
    await sql`delete from ai_model where key in ${sql([key, `${key}-copy`])}`
    await sql.end()
  }
})
