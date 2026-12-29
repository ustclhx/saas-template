import { fileURLToPath } from 'node:url'
import type { TemplateConfig } from '@saas/config'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'
import templateConfig from '../../../template.config.ts'
import { bundledAnalytics, clientAnalytics } from './client-analytics.ts'
import { clientTemplateConfig } from './client-template-config.ts'
import { webAlias } from './web-alias.ts'

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))

const POSTHOG = { posthogKey: 'key', posthogHost: 'https://eu.i.posthog.com' }
const CLARITY = { clarityProjectId: 'abc123' }
const CLOUDFLARE = { cloudflareToken: 'token' }

function config(
  analytics: Partial<TemplateConfig['analytics']>,
  provider: TemplateConfig['features']['analytics'] = 'plausible',
) {
  return {
    ...templateConfig,
    features: { ...templateConfig.features, analytics: provider },
    analytics: {
      ...templateConfig.analytics,
      posthogKey: '',
      clarityProjectId: '',
      cloudflareToken: '',
      ...analytics,
    },
  }
}

/** 按配置打出浏览器生产包，返回里面还留着哪几项的代码 */
async function bundled(settings: ReturnType<typeof config>) {
  const entry = '\0analytics-entry'
  const result = await build({
    root: path('..'),
    configFile: false,
    logLevel: 'error',
    plugins: [
      webAlias(),
      clientTemplateConfig(path('../../../template.config.ts'), settings),
      clientAnalytics(settings),
      {
        name: 'entry',
        resolveId: (id) => (id === entry ? id : undefined),
        load: (id) =>
          id === entry
            ? `export { ProductAnalytics } from ${JSON.stringify(path('../src/features/analytics/analytics.tsx'))}
export { analyticsHeadScripts } from ${JSON.stringify(path('../src/features/analytics/head.ts'))}`
            : undefined,
      },
    ],
    build: {
      write: false,
      rolldownOptions: {
        input: entry,
        preserveEntrySignatures: 'strict',
        external: [/^react/, /^@tanstack\//, /paraglide\/runtime\.js$/],
      },
    },
  })
  const code = [result]
    .flat()
    .flatMap((item) => ('output' in item ? item.output : []))
    .map((item) => (item.type === 'chunk' ? item.code : ''))
    .join('\n')
  // 公用部分一直都在：没有打到空包
  expect(code).toContain('page_view')
  return {
    posthog: code.includes('opt_out_capturing'),
    clarity: code.includes('clarity.ms/tag'),
    clarityGate: code.includes(String.raw`clarity\.ms$`),
    cloudflare: code.includes('static.cloudflareinsights.com'),
    tokenAddress: code.includes('__sawTokenAddress'),
  }
}

describe('浏览器生产包按配置裁掉没启用的统计', () => {
  const none = {
    posthog: false,
    clarity: false,
    clarityGate: false,
    cloudflare: false,
    tokenAddress: false,
  }
  it.each([
    ['全关', config({}), none],
    ['只开 PostHog', config(POSTHOG, 'posthog'), { ...none, posthog: true, tokenAddress: true }],
    [
      '只开 Clarity',
      config(CLARITY),
      { ...none, clarity: true, clarityGate: true, tokenAddress: true },
    ],
    ['只开 Cloudflare', config(CLOUDFLARE), { ...none, cloudflare: true, tokenAddress: true }],
    [
      '三项全开',
      config({ ...POSTHOG, ...CLARITY, ...CLOUDFLARE }, 'posthog'),
      { posthog: true, clarity: true, clarityGate: true, cloudflare: true, tokenAddress: true },
    ],
  ])('%s', async (_name, settings, expected) => {
    expect(await bundled(settings)).toEqual(expected)
  })
})

it('启用条件与运行时一致：选了 PostHog 但没填 key、项目 ID 不合法或只有空格都算没启用', () => {
  const off = { POSTHOG_BUNDLED: false, CLARITY_BUNDLED: false, CLOUDFLARE_BUNDLED: false }
  expect(bundledAnalytics(config({}, 'posthog'))).toEqual(off)
  expect(bundledAnalytics(config({ ...POSTHOG, posthogHost: ' ' }, 'posthog'))).toEqual(off)
  expect(bundledAnalytics(config(POSTHOG))).toEqual(off)
  expect(bundledAnalytics(config({ clarityProjectId: 'a"b', cloudflareToken: ' ' }))).toEqual(off)
  expect(bundledAnalytics(config({ clarityProjectId: ' abc ' })).CLARITY_BUNDLED).toBe(true)
})
