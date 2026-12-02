import { teardownSmokeCatalog } from './smoke-setup.ts'

/** 冒烟结束后停用冒烟套餐：它写在本地 worktree 库里，否则会一直出现在定价页与之后的截图中 */
export default async function teardown() {
  await teardownSmokeCatalog()
}
