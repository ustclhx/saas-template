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
  paths: {
    readonly publicPaths: readonly string[]
    readonly privatePaths: readonly string[]
    /** 分享页与分享卡片的目录，之下的地址都要能抓 */
    readonly sharePaths?: readonly string[]
  },
): string[]

export interface PageText {
  readonly text: string
  readonly spaced: string
}
export function readPage(html: string): PageText & { headings: string[]; jsonLd: unknown[] }
export function containsFact(page: PageText, fact: string): boolean
export function pageProblems(
  html: string,
  options?: { readonly facts?: readonly string[] } & (
    | { readonly pricing?: 'live' | undefined }
    /** `lang`：这个入口应有的语言 */
    | { readonly pricing: 'preview'; readonly lang: string }
  ),
): string[]

export interface GeoPlan {
  readonly baseUrl: string
  readonly pages: readonly string[]
  /** 定价页的模式；没有公开定价页时为 null */
  readonly pricing: 'live' | 'preview' | null
  readonly pricingPages: readonly { readonly path: string; readonly lang: string }[]
  readonly facts: Readonly<Record<string, readonly string[]>>
  readonly privatePaths: readonly string[]
  readonly sharePaths: readonly string[]
}
/** 路径对应必含文字；键是站点域名时，值是只给那个站点用的一份 */
export type GeoFacts = Readonly<
  Record<string, readonly string[] | Readonly<Record<string, readonly string[]>>>
>
export function geoPlan(input: {
  readonly baseUrl: string
  readonly required?: readonly string[] | undefined
  readonly pricing?: readonly string[] | undefined
  readonly config: {
    readonly marketing: { readonly enabled: boolean; readonly pricingPreview: boolean }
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
          previewHost?: string | undefined
          defaultLocale?: string | null | undefined
        }[]
      }
    }
  }
  readonly projectFacts: GeoFacts
}): GeoPlan
export function checkGeo(plan: GeoPlan & { readonly fetchImpl?: typeof fetch }): Promise<string[]>
