import type { Database } from '@saas/db'
import { createServerOnlyFn } from '@tanstack/react-start'

// 后台概况「待处理」的作品计数（admin-charts-console 决策 6）。只在服务端调用，
// 审核查询按需 import()，不进后台入口包的水合闭包。

/** 作品待审核：待审核 + 已隐藏，与后台导航上的数量同一口径 */
export const countStudioAwaitingReview = createServerOnlyFn(async (db: Database, site?: string) => {
  const { countStudioReviewQueue } = await import('./moderation-queue.server.ts')
  return countStudioReviewQueue(db, site)
})

/** 投诉待处理：有未处理举报的作品数 */
export const countStudioOpenReports = createServerOnlyFn(async (db: Database, site?: string) => {
  const { countStudioReviewTabs } = await import('./moderation-queue.server.ts')
  return (await countStudioReviewTabs(db, site)).reported
})
