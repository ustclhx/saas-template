import type { PrerenderRules } from '../src/features/marketing/prerender.ts'

export const AMBIGUOUS_CODES: readonly string[]
export function pricingHtmlProblems(html: string): string[]
export function checkPricingHtml(
  clientDir: string,
  config: {
    readonly marketing: { readonly enabled: boolean }
    readonly billing: { readonly enabled: boolean }
    readonly i18n: {
      readonly enabled: boolean
      readonly locales: readonly string[]
      readonly defaultLocale: string
    }
  },
  rules?: PrerenderRules,
): string[]
