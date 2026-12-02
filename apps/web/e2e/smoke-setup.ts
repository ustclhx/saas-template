import { createDb, plan, planPrice } from '@saas/db'
import { readLocalEnv } from '@saas/db/worktree-env'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { eq } from 'drizzle-orm'

export const SMOKE_PRICE_ID = '019a0000-0000-7000-8000-000000000002'
export const SMOKE_PLAN_ID = '019a0000-0000-7000-8000-000000000001'

/** 冒烟只写本机 worktree 库或 CI 的一次性 saas_ci_e2e 库 */
function smokeDatabaseUrl() {
  const connectionString = readLocalEnv('MIGRATION_DATABASE_URL')
  if (!connectionString) throw new Error('Smoke requires an isolated local database')
  const url = new URL(connectionString)
  if (
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    !(url.pathname.startsWith('/saas_wt_') || url.pathname === '/saas_ci_e2e')
  )
    throw new Error('Smoke requires a worktree database or saas_ci_e2e on localhost')
  for (const binding of ['HYPERDRIVE', 'HYPERDRIVE_CACHED']) {
    const value = readLocalEnv(`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`)
    if (!value) throw new Error(`Smoke requires an explicit local ${binding} connection`)
    const appUrl = new URL(value)
    if (appUrl.host !== url.host || appUrl.pathname !== url.pathname)
      throw new Error('Smoke migration and application connections must use the same database')
  }
  return connectionString
}

/**
 * 停用冒烟套餐与价格，不删除：冒烟购买产生的订单引用该价格。
 * 冒烟结束（smoke-teardown.ts）与截图前（touch-targets-setup.ts）调用，避免本地定价页多出该积分包。
 */
export async function deactivateSmokeCatalog(connectionString: string) {
  const db = createDb({ connectionString })
  try {
    await db.update(planPrice).set({ active: false }).where(eq(planPrice.id, SMOKE_PRICE_ID))
    await db.update(plan).set({ active: false }).where(eq(plan.id, SMOKE_PLAN_ID))
  } finally {
    await db.$client.end()
  }
}

export async function teardownSmokeCatalog() {
  await deactivateSmokeCatalog(smokeDatabaseUrl())
}

export default async function setup() {
  const db = createDb({ connectionString: smokeDatabaseUrl() })
  try {
    // 上一轮冒烟结束时已停用，这里重新启用
    await db
      .insert(plan)
      .values({
        id: SMOKE_PLAN_ID,
        key: 'ci-smoke-credit-pack',
        name: 'CI smoke credits',
        type: 'credit_pack',
        credits: 100,
        features: DEFAULT_FREE_FEATURES,
        active: true,
      })
      .onConflictDoUpdate({ target: plan.id, set: { active: true } })
    await db
      .insert(planPrice)
      .values({
        id: SMOKE_PRICE_ID,
        planId: SMOKE_PLAN_ID,
        provider: 'stripe',
        providerPriceId: 'smoke-credit-pack',
        amount: 1000,
        currency: 'usd',
        active: true,
      })
      .onConflictDoUpdate({ target: planPrice.id, set: { active: true } })
  } finally {
    await db.$client.end()
  }
}
