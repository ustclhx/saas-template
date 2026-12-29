export const PAGE_AGENTS: readonly string[]

export interface RobotsRule {
  readonly allow: boolean
  readonly path: string
}
export function parseRobots(text: string): {
  groups: { agents: string[]; rules: RobotsRule[] }[]
  signals: string[]
  managed: boolean
}
export function robotsAllows(rules: readonly RobotsRule[], path: string): boolean
export function robotsProblems(
  text: string,
  paths: { readonly publicPaths: readonly string[]; readonly privatePaths: readonly string[] },
): string[]

export interface PageText {
  readonly text: string
  readonly spaced: string
}
export function readPage(html: string): PageText & { headings: string[]; jsonLd: unknown[] }
export function containsFact(page: PageText, fact: string): boolean
export function pageProblems(
  html: string,
  options?: { readonly facts?: readonly string[]; readonly pricing?: boolean },
): string[]

export interface GeoPlan {
  readonly baseUrl: string
  readonly pages: readonly string[]
  readonly pricingPaths: readonly string[]
  readonly facts: Readonly<Record<string, readonly string[]>>
  readonly privatePaths: readonly string[]
}
export function geoPlan(input: {
  readonly baseUrl: string
  readonly required?: readonly string[] | undefined
  readonly pricing?: readonly string[] | undefined
  readonly config: {
    readonly billing: { readonly enabled: boolean }
    readonly i18n: {
      readonly enabled: boolean
      readonly locales: readonly string[]
      readonly defaultLocale: string
    }
    readonly seo: {
      readonly linking: {
        readonly sites: readonly {
          locales: readonly string[]
          hosts?: readonly string[] | undefined
        }[]
      }
    }
  }
  readonly projectFacts: Readonly<Record<string, readonly string[]>>
}): GeoPlan
export function checkGeo(plan: GeoPlan & { readonly fetchImpl?: typeof fetch }): Promise<string[]>
