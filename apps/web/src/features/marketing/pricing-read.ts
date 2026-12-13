import { type Database, plan, planPrice } from '@saas/db'
import { asc, desc, eq, sql } from 'drizzle-orm'
import { readProjectPricingData } from './pricing-catalog.project.ts'
import type { PricingCatalog } from './pricing-data.ts'

/** 目录读取所在的只读事务：套餐、价格、项目附加数据与目录版本出自同一个数据库快照。 */
export type PricingReader = Parameters<Parameters<Database['transaction']>[0]>[0]

export interface VersionedPricingCatalog {
  readonly catalog: PricingCatalog
  /**
   * 读取时的数据库快照（`pg_current_snapshot()`，形如 `xmin:xmax:xip,...`），用来比较两份目录谁更新：
   * 比较规则见 pricing-cache.server.ts 的 compareCatalogVersions。它由数据库给出，不依赖墙钟或 updated_at，
   * 直接 SQL 改价同样会推进它。
   */
  readonly version: string
}

/**
 * 公开展示只保留有效价格；支付可用性由每次请求的运行时配置决定。
 * 在可重复读的只读事务里读：第一句取快照版本，之后的查询都看到同一个快照，版本与内容严格对应。
 * 调用方须传不经查询缓存的连接（业务库 `runtime.db`）：经缓存连接时版本与数据可能各自来自不同时间的缓存结果。
 */
export async function readPricingCatalog(db: Database): Promise<VersionedPricingCatalog> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      db.transaction(read, { isolationLevel: 'repeatable read', accessMode: 'read only' }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Pricing database timeout')), 3000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function read(tx: PricingReader): Promise<VersionedPricingCatalog> {
  const [snapshot] = await tx.execute<{ version: string }>(
    sql`select pg_current_snapshot()::text as version`,
  )
  if (!snapshot) throw new Error('Pricing snapshot version unavailable')
  const plans = await tx
    .select({
      id: plan.id,
      key: plan.key,
      name: plan.name,
      type: plan.type,
      credits: plan.credits,
      creditExpiryDays: plan.creditExpiryDays,
      features: plan.features,
    })
    .from(plan)
    .where(eq(plan.active, true))
    .orderBy(asc(plan.sort))
  const prices = await tx
    .select()
    .from(planPrice)
    .where(eq(planPrice.active, true))
    .orderBy(desc(planPrice.createdAt), desc(planPrice.id))
  const project = await readProjectPricingData(tx)
  return {
    version: snapshot.version,
    catalog: {
      plans,
      prices: prices
        .filter((price) => plans.some((plan) => plan.id === price.planId))
        .map(({ providerPriceId, createdAt: _createdAt, updatedAt: _updatedAt, ...price }) => ({
          ...price,
          available:
            Boolean(providerPriceId) &&
            !providerPriceId.startsWith('unsynced:') &&
            price.currency.toUpperCase() === 'USD',
        })),
      // 母版没有附加数据时不写这个键，缓存与快照内容与以前相同
      ...(project === undefined ? {} : { project }),
    },
  }
}
