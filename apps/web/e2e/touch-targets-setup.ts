import { readLocalEnv } from '@saas/db/worktree-env'
import catalogSetup from './catalog-setup.ts'
import { fixtureDb } from './fixtures.ts'
import { deactivateSmokeCatalog } from './smoke-setup.ts'

/**
 * 截图前的价格目录夹具：写入示例目录，并停用冒烟套餐。
 * 冒烟中途退出、未执行 smoke-teardown 时，worktree 库中仍可能留有启用的冒烟套餐。
 *
 * 另外临时启用示例目录中 pro、team 的 stripe 月付与年付价格（touch-pages 截定价页的月付 / 年付切换），返回的函数在全部用例后恢复。
 * 开发服务器把公开价格目录在内存中缓存 1 小时（features/marketing/pricing-data.ts 的 PRICING_TTL_MS），
 * 在用例里改价格时，结果取决于哪个用例先访问 /pricing；这里在任何用例之前写入，
 * touch-targets 与 touch-pages 看到的都是同一份目录，与文件顺序和 -g 筛选无关。
 * 本配置的开发服务器不复用（reuseExistingServer: false），不会带着上一次运行的缓存。
 */
export default async function touchTargetsSetup() {
  await catalogSetup()
  // catalog-setup 已确认 DATABASE_URL 指向隔离的 worktree 库
  await deactivateSmokeCatalog(readLocalEnv('DATABASE_URL') as string)

  const sql = fixtureDb()
  let activated: string[]
  try {
    activated = (
      await sql`update plan_price set active=true
        where active=false and provider='stripe' and interval is not null
          and plan_id in (select id from plan where key in ('pro','team') and active)
        returning id`
    ).map((row) => String(row.id))
  } finally {
    await sql.end()
  }
  return async () => {
    if (activated.length === 0) return
    const sql = fixtureDb()
    try {
      await sql`update plan_price set active=false where id in ${sql(activated)}`
    } finally {
      await sql.end()
    }
  }
}
