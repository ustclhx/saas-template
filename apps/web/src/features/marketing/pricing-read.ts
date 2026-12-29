import { type Database, plan, planPrice } from '@saas/db'
import { asc, desc, eq, sql } from 'drizzle-orm'
import { readProjectPricingData } from './pricing-catalog.project.ts'
import type { PricingCatalog } from './pricing-data.ts'

/**
 * 读库截止：超时的读取结果作废（不进内存、不写共享缓存），确认写的等待时间据此计算（pricing-cache.server.ts）。
 * 比请求愿意等的 3 秒（CATALOG_WAIT_MS）长：请求先返回加载态后，这次读库还能在后台完成并写缓存。
 * 等连接也算在内；事务开始后剩下的时间交给数据库执行（limitTransaction），到点时查询由数据库结束，连接交还连接池。
 */
export const PRICING_READ_TIMEOUT_MS = 5000

/** 目录读取所在的只读事务：套餐、价格与项目附加数据出自同一个数据库快照。 */
export type PricingReader = Parameters<Parameters<Database['transaction']>[0]>[0]

/**
 * 公开展示只保留有效价格；支付可用性由每次请求的运行时配置决定。
 * 在可重复读的只读事务里读：套餐、价格与项目附加数据看到同一个快照，不会拼出半新半旧的目录。
 * 调用方须传不经查询缓存的连接（业务库 `runtime.db`）：共享缓存按读库开始时间比较新旧（pricing-cache.server.ts）。
 * `started` 在拿到连接、开启只读事务之后、第一条查询之前调用：可重复读的快照在第一条查询时确定，
 * 这是应用侧能记到的最贴近快照的时刻；连接握手、排队的等待不算进去。它仍是近似：记时与快照之间还有一次往返。
 */
export async function readPricingCatalog(
  db: Database,
  started?: () => void,
): Promise<PricingCatalog> {
  const deadline = performance.now() + PRICING_READ_TIMEOUT_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      db.transaction(
        async (tx) => {
          await limitTransaction(tx, deadline, ['lock_timeout', 'statement_timeout'])
          started?.()
          return read(tx, () => limitTransaction(tx, deadline))
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Pricing database timeout')),
          PRICING_READ_TIMEOUT_MS,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 把剩余时间设成本事务的语句时限（`set local`，事务结束即失效，不影响连接池里的后续使用者）。`statement_timeout`
 * 按条计时，所以每条查询前重设一次；已经过了截止时间就不再查。`set` 不取快照，可重复读的快照仍由第一条查询确定。
 */
async function limitTransaction(
  tx: PricingReader,
  deadline: number,
  settings: readonly ('statement_timeout' | 'lock_timeout')[] = ['statement_timeout'],
) {
  for (const setting of settings) {
    const left = Math.ceil(deadline - performance.now())
    if (left <= 0) throw new Error('Pricing database timeout')
    await tx.execute(sql.raw(`set local ${setting} = ${left}`))
  }
}

async function read(tx: PricingReader, limit: () => Promise<void>): Promise<PricingCatalog> {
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
  await limit()
  const prices = await tx
    .select()
    .from(planPrice)
    .where(eq(planPrice.active, true))
    .orderBy(desc(planPrice.createdAt), desc(planPrice.id))
  await limit()
  const project = await readProjectPricingData(tx)
  return {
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
  }
}
