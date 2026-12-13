import { seedCatalog } from '@saas/billing'
import { createDb } from '@saas/db'
import { readLocalEnv } from '@saas/db/worktree-env'
import { PRICING_CACHE_KEY } from '../src/features/marketing/pricing-cache.server.ts'
import { deleteLocalCacheKey } from './local-cache.ts'

/**
 * 价格目录夹具（harden-derived-project-checks D2）：公开定价在首次访问时从快照或共享缓存渲染，
 * 若后台刷新早于目录写入，后续用例可能读到空目录。这里在用例开始前写入项目自己的示例目录，
 * 结果与用例顺序无关；seedCatalog 按套餐 key upsert、价格按元组去重，重复运行幂等且保留后台授权的 models。
 * 写入后删除本地共享缓存里上次运行留下的目录，首次访问 /pricing 时从本轮写入的目录刷新。
 */
export default async function catalogSetup() {
  const url = readLocalEnv('DATABASE_URL')
  // 与 fixtures.ts 的 fixtureDb 相同：只写隔离的 worktree 库，不落到共享开发库。
  if (!url || !new URL(url).pathname.startsWith('/saas_wt_'))
    throw new Error('E2E catalog setup requires an isolated worktree DATABASE_URL')
  const db = createDb({ connectionString: url })
  try {
    await seedCatalog(db)
  } finally {
    await db.$client.end()
  }
  deleteLocalCacheKey(PRICING_CACHE_KEY)
}
