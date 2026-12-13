import { plausibleSite, pvuvSite } from '@saas/config'
import { createServerFn } from '@tanstack/react-start'
import { publicRead } from '../../server/public-read.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'

export const getSeoOrigin = createServerFn({ method: 'GET' })
  .middleware([publicRead])
  .handler(() => getWebRuntime().config.APP_URL)

/**
 * 按环境取值：同一套代码在 staging 与生产注入各自的 site，绝不写进构建常量。
 * 多站时预渲染 HTML 被各访问域名共用，只下发映射，由浏览器按 location.hostname 选择 site。
 * Plausible 与可选的 pvuv（add-growth-autoprovision 决策 7）合在一次请求里：客户端重跑根 loader 时不多发请求。
 */
export const getAnalyticsSites = createServerFn({ method: 'GET' })
  .middleware([publicRead])
  .handler(() => {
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
