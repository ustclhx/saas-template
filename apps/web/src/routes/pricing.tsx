import {
  createFileRoute,
  notFound as featureNotFound,
  getRouteApi,
  useRouter,
} from '@tanstack/react-router'
import { type ReactNode, type Ref, useEffect, useRef } from 'react'
import { trackEvent } from '../features/analytics/track.ts'
import { MarketingShell } from '../features/marketing/marketing-shell.tsx'
import { StaticPageBreadcrumb, staticTrail } from '../features/marketing/page-links.tsx'
import { getMarketingPricing } from '../features/marketing/pricing.functions.ts'
import {
  groupPricingPlans,
  marketingPlans,
  type PricingCatalog,
  type PricingKind,
  packExpiryDays,
  pricingKind,
} from '../features/marketing/pricing-data.ts'
import { PROJECT_PRICING_KIND } from '../features/marketing/pricing-kind.project.ts'
import { useLivePricing } from '../features/marketing/pricing-live.ts'
import { loadPricing } from '../features/marketing/pricing-loader.isomorphic.ts'
import { PRICING_MODE } from '../features/marketing/pricing-mode.ts'
import {
  PricingBody,
  PricingError,
  PricingFacts,
  PricingFaq,
  PricingGroups,
  PricingHero,
  PricingSkeleton,
  type PricingState,
} from '../features/marketing/pricing-page.tsx'
import { PricingPreviewPage } from '../features/marketing/pricing-preview-page.tsx'
import {
  originFromMatches,
  pageHead,
  staticPage,
  structuredDataJson,
} from '../features/seo/metadata.ts'
import { mainLabel } from '../features/seo/page-links.ts'
import { breadcrumbListData, pricingData } from '../features/seo/structured-data.ts'
import { getLocale } from '../paraglide/runtime.js'

export const Route = createFileRoute('/pricing')({
  // 骨架默认留在路由表里，每个页面都会下载；与页面组件拆在一起，打开定价页时才下载
  // （pending-component.scan.test.ts 检查）
  codeSplitGroupings: [['component', 'pendingComponent'], ['errorComponent']],
  beforeLoad: () => {
    if (!PRICING_MODE) throw featureNotFound()
  },
  // 预告价格由页面组件自己带着：loader 不拆包，在这里引用内容会把它带进首页脚本
  loader: ({ abortController }) =>
    PRICING_MODE === 'preview' ? null : loadPricing(abortController.signal),
  component: PricingPage,
  pendingComponent: () => (
    <PricingFrame state="loading">
      <PricingSkeleton />
    </PricingFrame>
  ),
  errorComponent: PricingFailed,
  head: ({ matches }) => {
    const page = staticPage('/pricing', getLocale())
    const appUrl = originFromMatches(matches)
    return pageHead(page, appUrl, [
      breadcrumbListData(staticTrail(page.path, page.locale), mainLabel(page), appUrl, page.locale),
    ])
  },
})

/**
 * 套餐报价的结构化数据：只在页面显示正式目录时输出，金额始终与显示一致（按小时重读后一起更新）。
 * 目录未确认时不输出，不能把示例金额或「缺货」告诉搜索引擎。
 */
function PricingOffers({ catalog }: { catalog: PricingCatalog }) {
  const { appUrl } = getRouteApi('__root__').useLoaderData()
  return pricingData(catalog, appUrl, getLocale()).map((data) => (
    <script
      key={data.productID}
      type="application/ld+json"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: 自有目录数据，已转义 `<`
      dangerouslySetInnerHTML={{ __html: structuredDataJson(data) }}
    />
  ))
}

function PricingFrame({
  state,
  plans,
  bodyRef,
  children,
  packExpiry,
  kind = PROJECT_PRICING_KIND,
}: {
  state: PricingState
  plans?: number | undefined
  bodyRef?: Ref<HTMLElement>
  children: ReactNode
  /** 真实目录里积分包的有效期；目录未确认时不传，规则条先占位 */
  packExpiry?: number | null | undefined
  kind?: PricingKind | undefined
}) {
  return (
    <MarketingShell>
      <StaticPageBreadcrumb path="/pricing" className="mx-auto max-w-6xl px-4 pt-12 md:px-8" />
      <PricingHero kind={kind} />
      {kind === 'both' && <PricingFacts packExpiry={packExpiry} />}
      <PricingBody state={state} plans={plans} {...(bodyRef && { ref: bodyRef })}>
        {children}
      </PricingBody>
      <PricingFaq />
    </MarketingShell>
  )
}

function PricingFailed() {
  const router = useRouter()
  return (
    <PricingFrame state="unavailable">
      <PricingError onRetry={() => void router.invalidate()} />
    </PricingFrame>
  )
}

/** 快重读（cachedOnly）只查共享缓存，小时轮询正常读取 */
const readPricing = (cachedOnly: boolean, signal: AbortSignal) =>
  getMarketingPricing({ data: { cachedOnly }, signal })

function PricingPage() {
  const initial = Route.useLoaderData()
  if (PRICING_MODE === 'preview') return <PricingPreviewPage />
  return initial && <LivePricingPage initial={initial} />
}

function LivePricingPage({ initial }: { initial: Awaited<ReturnType<typeof loadPricing>> }) {
  const body = useRef<HTMLElement>(null)
  const { catalog, status, retry } = useLivePricing(initial, readPricing)
  const settled = status === 'ready'
  useEffect(() => trackEvent('paywall_view'), [])
  const plans = marketingPlans(catalog)
  const groups = groupPricingPlans(plans)
  const kind = pricingKind(plans)
  return (
    <PricingFrame
      state={status}
      plans={settled ? plans.filter((plan) => plan.prices.length > 0).length : undefined}
      bodyRef={body}
      kind={kind}
      packExpiry={settled ? packExpiryDays(groups.creditPacks) : undefined}
    >
      {settled ? (
        <>
          <PricingOffers catalog={catalog} />
          <PricingGroups
            groups={groups}
            paymentsAvailable={catalog.providers.some((provider) => provider.available)}
            purchaseClosed={'purchaseClosed' in catalog && catalog.purchaseClosed}
          />
        </>
      ) : status === 'unavailable' ? (
        // 重读用尽仍没有正式目录：不展示任何金额，交给访客重试（重新读取并调度刷新）
        <PricingError
          onRetry={() => {
            body.current?.focus({ preventScroll: true })
            retry()
          }}
        />
      ) : (
        <PricingSkeleton />
      )}
    </PricingFrame>
  )
}
