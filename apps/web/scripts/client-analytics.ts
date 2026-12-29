import { fileURLToPath } from 'node:url'
import type { TemplateConfig } from '@saas/config'
import { normalizePath, type Plugin } from 'vite'

type AnalyticsConfig = {
  features: Pick<TemplateConfig['features'], 'analytics'>
  analytics: Pick<
    TemplateConfig['analytics'],
    'posthogKey' | 'posthogHost' | 'clarityProjectId' | 'cloudflareToken'
  >
}

/** 各项的启用条件，与 src/features/analytics 里运行时的判断一致：client.ts mayCapture、track.ts startClarity、head.ts */
export function bundledAnalytics({ features, analytics }: AnalyticsConfig) {
  return {
    POSTHOG_BUNDLED:
      features.analytics === 'posthog' &&
      analytics.posthogKey.trim() !== '' &&
      analytics.posthogHost.trim() !== '',
    CLARITY_BUNDLED: /^[a-z0-9]+$/i.test(analytics.clarityProjectId.trim()),
    CLOUDFLARE_BUNDLED: analytics.cloudflareToken.trim() !== '',
  }
}

const target = normalizePath(
  fileURLToPath(new URL('../src/features/analytics/bundled.ts', import.meta.url)),
)

/**
 * 浏览器生产构建按配置裁掉没启用的 PostHog、Clarity 与 Cloudflare Web Analytics：把 bundled.ts 换成固定值，
 * 打包器据此删掉走不到的代码。只作用于生产构建的 client 环境，服务端与 dev 不变。
 */
export function clientAnalytics(config: AnalyticsConfig): Plugin {
  const code = Object.entries(bundledAnalytics(config))
    .map(([name, enabled]) => `export const ${name} = ${enabled}`)
    .join('\n')
  return {
    name: 'saas:client-analytics',
    apply: 'build',
    enforce: 'pre',
    applyToEnvironment: (environment) => environment.name === 'client',
    load(id) {
      if (normalizePath(id.split('?')[0] ?? '') === target) return code
    },
  }
}
