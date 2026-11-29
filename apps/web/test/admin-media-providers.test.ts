import { aiModel, dbSettingStore, setting, user } from '@saas/db'
import { newId } from '@saas/shared'
import { eq, like } from 'drizzle-orm'
import { afterAll, expect, it } from 'vitest'
import { runAdminAction } from '../src/features/admin/action.ts'
import { readAdminMediaProviderSetting } from '../src/features/admin/media-providers.ts'
import { writeRuntimeSetting } from '../src/features/admin/settings.ts'
import { saveAdminModelRecord } from '../src/features/ai/admin-models.ts'
import { templateConfig } from '../src/server/template-config.ts'
import { createAdminTestDb } from './admin-test-resources.ts'

// add-media-provider-fallback 9.1 / 9.2：后台设置页写入 ai.mediaProviders，后台模型页按设置校验服务商。
const db = createAdminTestDb()
const KEY = 'ai.mediaProviders'
const MODEL_PREFIX = `media-providers-${newId()}-`
const capabilities = { workersAiAvailable: false, aiFaultInjectionEnabled: false }

async function admin() {
  const id = newId()
  await db
    .insert(user)
    .values({ id, name: 'Media admin', email: `${id}@media.test`, role: 'admin' })
  return { db, admin: { id }, ip: '203.0.113.15' }
}
const write = (context: Awaited<ReturnType<typeof admin>>, value: unknown) =>
  runAdminAction(context, { name: 'setting.update', input: { entries: [[KEY, value]] } }, (scope) =>
    writeRuntimeSetting(scope, KEY, value),
  )
// 新建模型属敏感动作（需重新验证）；这里只验证服务商校验，直接在事务内调用保存逻辑。
const saveKieModel = (context: Awaited<ReturnType<typeof admin>>) =>
  db.transaction((tx) =>
    saveAdminModelRecord(
      { admin: context.admin, tx, audit: async () => {} },
      {
        key: `${MODEL_PREFIX}${newId()}`,
        kind: 'image',
        provider: 'kie',
        providerModelId: 'google/nano-banana',
        enabled: false,
        tags: [],
        sort: 0,
        pricing: { mode: 'per_call', credits: 3 },
        paramsSchema: null,
      },
      capabilities,
    ),
  )

afterAll(async () => {
  await db.delete(setting).where(eq(setting.key, KEY))
  await db.delete(aiModel).where(like(aiModel.key, `${MODEL_PREFIX}%`))
})

it.skipIf(!templateConfig.plugins.media)(
  '运行时启用 kie 后不经部署即可登记 kie 模型；未登记的服务商 ID 被拒绝并指出该 ID，原设置不变',
  async () => {
    const context = await admin()
    await db.delete(setting).where(eq(setting.key, KEY))
    await expect(saveKieModel(context)).rejects.toMatchObject({ code: 'MEDIA_PROVIDER_DISABLED' })

    await write(context, ['fal', 'kie'])
    expect(await saveKieModel(context)).toEqual(expect.any(String))

    await expect(write(context, ['fal', 'nope'])).rejects.toMatchObject({
      code: 'INVALID_SETTING_VALUE',
      message: 'Unknown media provider: nope',
    })
    expect(await dbSettingStore(db).find(KEY)).toEqual(['fal', 'kie'])

    // 设置页数据：已登记服务商全部列出，只报是否已配置，不含密钥值。
    const view = await readAdminMediaProviderSetting(db, {
      KIE_API_KEY: 'k',
      KIE_WEBHOOK_SECRET: 's',
    })
    expect(view).toMatchObject({ value: ['fal', 'kie'], fallback: false })
    expect(view?.providers).toEqual(
      expect.arrayContaining([
        { id: 'kie', kinds: ['image', 'video'], configured: true },
        { id: 'fal', kinds: ['image', 'video'], configured: false },
      ]),
    )
    expect(JSON.stringify(view)).not.toContain('"k"')

    // 改回 null 即沿用模板默认，kie 再次不可登记。
    await write(context, null)
    await expect(saveKieModel(context)).rejects.toMatchObject({ code: 'MEDIA_PROVIDER_DISABLED' })
  },
)
