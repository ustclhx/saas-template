import assert from 'node:assert/strict'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { renderToStaticMarkup } from 'react-dom/server'
import { localePath } from '../../src/features/i18n/locale-url.ts'
import { localizeRequest } from '../../src/features/i18n/request.server.ts'
import { readMarketingPricing } from '../../src/features/marketing/pricing.server.ts'
import { marketingPlans } from '../../src/features/marketing/pricing-data.ts'
import { pricingSnapshot } from '../../src/features/marketing/pricing-snapshot.ts'
import { RichContent } from '../../src/features/marketing/rich-content.tsx'
import { Features } from '../../src/features/marketing/sections/features.tsx'
import { Pricing } from '../../src/features/marketing/sections/pricing.tsx'
import { robots, sitemap } from '../../src/features/seo/crawlers.ts'
import '../../src/features/seo/origin.functions.ts'
import '../../src/features/i18n/preference.functions.ts'
import { baseLocale, getLocale, locales } from '../../src/paraglide/runtime.js'
import type { WebRuntime } from '../../src/server/runtime.ts'

const tasks: Promise<unknown>[] = []
const runtime = {
  background: { waitUntil: (task: Promise<unknown>) => tasks.push(task) },
  config: { APP_URL: 'https://public.example', PAYMENT_MODE: 'invalid' },
  get db() {
    throw new Error('Public rendering accessed the business database')
  },
  get auth() {
    throw new Error('Public rendering accessed auth')
  },
  get publicDb() {
    throw new Error('Pricing database is offline')
  },
  cache: {
    get() {
      throw new Error('Public rendering queried payment cache')
    },
    put() {
      throw new Error('Public rendering wrote payment cache')
    },
    delete() {
      throw new Error('Public rendering deleted payment cache')
    },
  },
} as unknown as WebRuntime

async function main() {
  // 共享缓存与数据库都不可用，快照仍可渲染，后台刷新失败不影响响应。
  const catalog = await readMarketingPricing(runtime)
  assert.equal(tasks.length, 1)
  await Promise.all(tasks)
  // 快照里的示例套餐与金额不下发，页面据 snapshot 显示加载态
  assert.equal(catalog.snapshot, true)
  assert.deepEqual([catalog.plans, catalog.prices], [[], []])
  assert.equal(
    catalog.providers.every((provider) => !provider.available),
    true,
  )

  // 按实际编译的语言枚举：关多语言的项目只编译默认语言
  for (const locale of locales) {
    const response = await localizeRequest(
      // 默认语言无前缀（/en/pricing 会 301 到 /pricing，openspec multilingual-seo 2.2）
      new Request(`https://public.example${localePath('/pricing', locale, baseLocale)}`),
      runtime,
      async () => {
        assert.equal(getLocale(), locale)
        const root = createRootRoute()
        const page = createRoute({
          getParentRoute: () => root,
          path: '/',
          component: () => (
            <>
              <Features />
              <Pricing plans={marketingPlans(pricingSnapshot)} />
              <RichContent html="<h2>Public legal content</h2>" />
            </>
          ),
        })
        const router = createRouter({
          routeTree: root.addChildren([page]),
          history: createMemoryHistory({ initialEntries: ['/'] }),
        })
        await router.load()
        return new Response(renderToStaticMarkup(<RouterProvider router={router} />))
      },
    )
    const html = await response.text()
    assert.equal(response.status, 200)
    assert.ok(html.includes('id="features"'))
    assert.ok(html.includes('id="pricing"'))
    assert.ok(html.includes('Public legal content'))
    assert.ok(html.includes(pricingSnapshot.plans[0]?.name ?? 'Missing plan'))
  }
  assert.ok(robots(runtime.config.APP_URL).includes('https://public.example/sitemap.xml'))
  assert.ok(
    sitemap(
      [{ path: '/', locale: baseLocale, title: 'Home', description: 'Home' }],
      runtime.config.APP_URL,
    ).includes('<loc>https://public.example/</loc>'),
  )
  process.stdout.write('Node public import and no-database rendering passed\n')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
