import { pvuvSite } from '@saas/config'
import { createServerFn } from '@tanstack/react-start'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'

/**
 * 按环境读取 pvuv 配置（PVUV_SITE / PVUV_SITES），不写进构建常量。未配置时为 null，
 * 根布局据此不输出任何 pvuv 内容（add-growth-autoprovision 决策 7）。
 */
export const getPvuvSite = createServerFn({ method: 'GET' }).handler(() => {
  const site = pvuvSite(templateConfig.features.analytics, getWebRuntime().config)
  return site ? { fallback: site.fallback, sites: { ...site.sites } } : null
})
