import type { PricingKind } from '../src/features/marketing/pricing-data.ts'

export const PRICING_KINDS = [
  'both',
  'subscriptions',
  'packs',
] as const satisfies readonly PricingKind[]
export const PRICING_KIND_PARAM = 'e2e-pricing-kind'

export function requestedPricingKind(url: string, fallback: PricingKind): PricingKind {
  const value = new URL(url).searchParams.get(PRICING_KIND_PARAM)
  return PRICING_KINDS.find((kind) => kind === value) ?? fallback
}
