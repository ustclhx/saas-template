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

  // 进程被强杀（kill -9、终端直接关闭）时返回的恢复函数不会执行：这些价格留在启用状态，
  // 下一次运行的 update 只挑 active=false 的行，不会记下这些已启用的价格，结束后也不会恢复，需要手动停用。
  // 不按上面的固定条件统一停用，免得把开发者自己手动启用的价格也停掉；先列出再按 id 停用要恢复的：
  //   docker compose -f infra/local/docker-compose.yml exec -T postgres psql -U postgres -d <worktree 库名> -c \
  //     "select pp.id, p.key, pp.interval, pp.active from plan_price pp join plan p on p.id = pp.plan_id
  //      where p.key in ('pro','team') and pp.provider = 'stripe' and pp.interval is not null"
  //   …  -c "update plan_price set active = false where id in ('<id>', '<id>')"
  // 库名见 .env.worktree 的 DATABASE_URL；开发服务器缓存价格目录 1 小时，停用后重启它。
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
