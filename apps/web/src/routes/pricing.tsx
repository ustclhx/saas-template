import { createFileRoute, notFound as featureNotFound, useRouter } from '@tanstack/react-router'
import { type ReactNode, useEffect } from 'react'
import { trackEvent } from '../features/analytics/track.ts'
import { MarketingShell } from '../features/marketing/marketing-shell.tsx'
import { StaticPageBreadcrumb, staticTrail } from '../features/marketing/page-links.tsx'
import { getMarketingPricing } from '../features/marketing/pricing.functions.ts'
import {
  groupPricingPlans,
  marketingPlans,
  packExpiryDays,
} from '../features/marketing/pricing-data.ts'
import { useLivePricing } from '../features/marketing/pricing-live.ts'
import {
  PricingBody,
  PricingError,
  PricingFacts,
  PricingFaq,
  PricingGroups,
  PricingHero,
  type PricingKind,
  PricingSkeleton,
  pricingKind,
} from '../features/marketing/pricing-page.tsx'
import { originFromMatches, pageHead, staticPage } from '../features/seo/metadata.ts'
import { mainLabel } from '../features/seo/page-links.ts'
import { breadcrumbListData, pricingData } from '../features/seo/structured-data.ts'
import { getLocale } from '../paraglide/runtime.js'
import { templateConfig } from '../server/template-config.ts'

export const Route = createFileRoute('/pricing')({
  beforeLoad: () => {
    if (!templateConfig.billing.enabled) throw featureNotFound()
  },
  loader: () => getMarketingPricing(),
  component: PricingPage,
  pendingComponent: () => (
    <PricingFrame>
      <PricingSkeleton />
    </PricingFrame>
  ),
  errorComponent: PricingFailed,
  head: ({ matches, loaderData }) => {
    const page = staticPage('/pricing', getLocale())
    const appUrl = originFromMatches(matches)
    return pageHead(page, appUrl, [
      breadcrumbListData(staticTrail(page.path, page.locale), mainLabel(page), appUrl, page.locale),
      // 构建快照态的可买状态与金额都未确认，不输出套餐报价（不能宣称缺货），水合后取到实时目录
      ...(loaderData && !loaderData.snapshot ? pricingData(loaderData, appUrl, page.locale) : []),
    ])
  },
})

function PricingFrame({
  children,
  facts,
  kind,
}: {
  children: ReactNode
  facts?: ReactNode
  kind?: PricingKind
}) {
  return (
    <MarketingShell>
      <StaticPageBreadcrumb path="/pricing" className="mx-auto max-w-6xl px-4 pt-12 md:px-8" />
      <PricingHero kind={kind} />
      {facts}
      <PricingBody>{children}</PricingBody>
      <PricingFaq />
    </MarketingShell>
  )
}

function PricingFailed() {
  const router = useRouter()
  return (
    <PricingFrame>
      <PricingError onRetry={() => void router.invalidate()} />
    </PricingFrame>
  )
}

/** 快重读（cachedOnly）只查共享缓存，小时轮询正常读取 */
const readPricing = (cachedOnly: boolean, signal: AbortSignal) =>
  getMarketingPricing({ data: { cachedOnly }, signal })

function PricingPage() {
  const router = useRouter()
  const { catalog, status } = useLivePricing(Route.useLoaderData(), readPricing)
  const settled = status === 'ready'
  useEffect(() => trackEvent('paywall_view'), [])
  const groups = groupPricingPlans(marketingPlans(catalog))
  const kind = pricingKind(groups)
  const both = kind === 'both' && groups.subscriptions.length > 0
  return (
    <PricingFrame
      kind={kind}
      facts={
        settled && both ? <PricingFacts packExpiry={packExpiryDays(groups.creditPacks)} /> : null
      }
    >
      {settled ? (
        <PricingGroups
          groups={groups}
          paymentsAvailable={catalog.providers.some((provider) => provider.available)}
        />
      ) : status === 'unavailable' ? (
        // 冷缓存重读用尽仍没有正式目录：不展示构建快照里的示例金额，交给访客重试（重新读取并调度刷新）
        <PricingError onRetry={() => void router.invalidate()} />
      ) : (
        <PricingSkeleton />
      )}
    </PricingFrame>
  )
}
