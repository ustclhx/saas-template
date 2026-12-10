// Node 直连下的 jsonb 写入回归。createDb 经 Drizzle 把 json/jsonb 参数序列化改为原样传递，裸 postgres
// 客户端则会再编码一次；两种都跑，写法只在其中一种客户端下正确时这里会失败。
import { createDb } from '@saas/db'
import postgres from 'postgres'
import { expect, it } from 'vitest'
import { runMetricsJsonbScenario } from './fixtures/metrics-jsonb.ts'

it.each([
  ['createDb', 2091],
  ['裸 postgres 客户端', 2092],
] as const)(
  '%s：已有旧行与缺行同批补算、常规重算遇已有行，jsonb 列都存为对象',
  async (client, year) => {
    const url = process.env.TEST_JOB_DATABASE_URL
    // 任务库可与业务库分开：清理必须连任务库，与 node-jobs-setup.ts 的取值一致
    const migratorUrl = process.env.TEST_JOB_MIGRATOR_URL ?? process.env.MIGRATION_DATABASE_URL
    if (!url || !migratorUrl) throw new Error('Isolated PG required')
    const db = createDb(url, { max: 2 })
    const migrator = createDb(migratorUrl, { max: 1 })
    // 不能经 createDb 借用：那会改掉这个客户端的 json 序列化
    const bare = postgres(url, { max: 2, fetch_types: false })
    try {
      // 前提：两种客户端的 json 序列化确实不同
      expect(db.$client.options.serializers['3802']?.('x')).toBe('x')
      expect(bare.options.serializers['3802']?.('x')).toBe('"x"')
      const target =
        client === 'createDb' ? db : Object.assign(Object.create(db), { $client: bare })
      await runMetricsJsonbScenario(target, migrator, year)
    } finally {
      await bare.end()
      await db.close()
      await migrator.close()
    }
  },
  60_000,
)
