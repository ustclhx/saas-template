import { readLocalEnv } from '@saas/db/worktree-env'
import catalogSetup from './catalog-setup.ts'
import { deactivateSmokeCatalog } from './smoke-setup.ts'

/**
 * 截图前的价格目录夹具：写入示例目录，并停用冒烟套餐。
 * 冒烟中途退出、未执行 smoke-teardown 时，worktree 库中仍可能留有启用的冒烟套餐。
 */
export default async function touchTargetsSetup() {
  await catalogSetup()
  // catalog-setup 已确认 DATABASE_URL 指向隔离的 worktree 库
  await deactivateSmokeCatalog(readLocalEnv('DATABASE_URL') as string)
}
