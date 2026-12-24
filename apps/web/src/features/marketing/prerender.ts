import { localePath, prefixLocale } from '../i18n/locale-url.ts'

/**
 * 预渲染范围（openspec add-marketing-i18n-seo design.md 决策 2）：首页、博客、法律页与文档页在构建期
 * 生成静态 HTML，访客请求不经过数据库（specs/marketing-site「营销页预渲染」）。
 * 定价页的静态 HTML 只有加载态，不含金额，打开后才读目录（pricing-loader.isomorphic.ts）；
 * 从这里去掉 `/pricing` 的项目，定价页保持动态：服务端读目录，金额随 HTML 返回。
 *
 * vite.config.ts 据此配置 TanStack Start 的 prerender.filter，因此这里不引用任何运行时模块。
 */
export const PRERENDERED_PREFIXES: readonly string[] = [
  '/pricing',
  '/blog',
  '/legal',
  '/docs',
  '/guides',
]

/** 决定预渲染范围的模板配置；关闭计费时定价页是 404，不生成 */
export interface PrerenderConfig {
  readonly marketing: { readonly enabled: boolean }
  readonly billing: { readonly enabled: boolean }
}

/** 定价页是否由构建期生成：构建清单、页面取数与产物检查共用这一个判断 */
export function isPricingPrerendered({ marketing, billing }: PrerenderConfig): boolean {
  return marketing.enabled && billing.enabled && PRERENDERED_PREFIXES.includes('/pricing')
}

/** 去掉语言前缀后判断是否预渲染；`locales` 为模板配置中的全部语言 */
export function isPrerenderedPath(
  path: string,
  locales: readonly string[],
  config: PrerenderConfig,
): boolean {
  if (!config.marketing.enabled) return false
  const pathname = (path.split(/[?#]/)[0] ?? '').replace(/\/+$/, '') || '/'
  const [, first = '', ...rest] = pathname.split('/')
  const delocalized = prefixLocale(first, locales)
    ? `/${rest.join('/')}`.replace(/\/$/, '') || '/'
    : pathname
  if (delocalized === '/') return true
  return PRERENDERED_PREFIXES.some(
    (prefix) =>
      (delocalized === prefix || delocalized.startsWith(`${prefix}/`)) &&
      (prefix !== '/pricing' || isPricingPrerendered(config)),
  )
}

/** 预渲染的入口页面：各语言首页与定价页（小写前缀，默认语言无前缀），其余页面由链接爬取得到 */
export function prerenderEntryPages(
  locales: readonly string[],
  defaultLocale: string,
  config: PrerenderConfig,
): { path: string }[] {
  if (!config.marketing.enabled) return []
  const paths = isPricingPrerendered(config) ? ['/', '/pricing'] : ['/']
  return locales.flatMap((locale) =>
    paths.map((path) => ({ path: localePath(path, locale, defaultLocale) })),
  )
}
