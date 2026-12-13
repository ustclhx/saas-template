import { plausibleSite, pvuvSite } from '@saas/config'
import { log } from '@saas/shared/log'
import { createServerFn } from '@tanstack/react-start'
import { OPTIONAL_READ_DEADLINE_MS, readWithin } from '../../server/optional-read.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { getImpersonation, type ImpersonationViewer } from '../admin/impersonation.functions.ts'

export const getSeoOrigin = createServerFn({ method: 'GET' }).handler(
  () => getWebRuntime().config.APP_URL,
)

/**
 * 按环境取值：同一套代码在 staging 与生产注入各自的 site，绝不写进构建常量。
 * 多站时预渲染 HTML 被各访问域名共用，只下发映射，由浏览器按 location.hostname 选择 site。
 * Plausible 与可选的 pvuv（add-growth-autoprovision 决策 7）合在一次请求里：客户端重跑根 loader 时不多发请求。
 */
export const getAnalyticsSites = createServerFn({ method: 'GET' }).handler(() => {
  const { config } = getWebRuntime()
  const site = plausibleSite(templateConfig.features.analytics, config)
  const pvuv = pvuvSite(templateConfig.features.analytics, config)
  const plausible = !site
    ? null
    : site.sites
      ? { domain: site.domain, scriptUrl: site.scriptUrl, sites: { ...site.sites } }
      : { domain: site.domain, scriptUrl: site.scriptUrl }
  return {
    plausible,
    pvuv: pvuv ? { fallback: pvuv.fallback, sites: { ...pvuv.sites } } : null,
  }
})

/**
 * 根布局中的会话装饰读取失败不能阻断公开页（无数据库预渲染）。没有会话 Cookie 的匿名请求在
 * requireFreshSession 验签前就返回 401，不读库。带会话时数据库在截止时间内没有返回（冷库、连接挂起）
 * 返回 'unknown'：页面不等它，横幅水合后用 getImpersonation 补查（impersonation-banner.tsx）。
 * 模拟登录状态属于当前会话，只在本次请求内读取，不进任何共享缓存。
 */
export const getSafeImpersonation = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ImpersonationViewer | null | 'unknown'> => {
    try {
      const result = await readWithin(getImpersonation(), OPTIONAL_READ_DEADLINE_MS)
      if (result.done) return result.value
      log.warn('site.impersonation_read_slow', { deadlineMs: OPTIONAL_READ_DEADLINE_MS })
      return 'unknown'
    } catch (error) {
      log.warn('site.impersonation_read_failed', { error })
      return null
    }
  },
)
