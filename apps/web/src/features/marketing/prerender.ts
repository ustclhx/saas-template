import { PROJECT_AUTH_PAGES } from '../auth/auth-pages.project.ts'
import { localePath, prefixLocale } from '../i18n/locale-url.ts'
import { PROJECT_PRICING_PAGES } from './pricing-pages.project.ts'

/**
 * 预渲染范围（openspec add-marketing-i18n-seo design.md 决策 2）：首页、博客、法律页与文档页在构建期
 * 生成静态 HTML，访客请求不经过数据库（specs/marketing-site「营销页预渲染」）。
 * 定价页的静态 HTML 只有加载态，不含金额，打开后才读目录（pricing-loader.isomorphic.ts）；
 * 从这里去掉 `/pricing` 的项目，定价页保持动态：服务端读目录，金额随 HTML 返回。
 * 登录、注册、忘记密码页另有清单（下面的 authPages），只在 Cloudflare 构建里生成。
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

/** 可以预渲染的登录类页面。重置密码、验证邮箱、接受邀请等地址里带令牌的页面不在此列，始终动态 */
export const AUTH_PATHS: readonly string[] = ['/login', '/register', '/forgot-password']

/** 决定预渲染范围的模板配置；关闭计费时定价页是 404，不生成 */
export interface PrerenderConfig {
  readonly marketing: { readonly enabled: boolean }
  readonly billing: { readonly enabled: boolean }
}

/** 项目的预渲染规则；测试传入固定规则，不随项目的选择变化 */
export interface PrerenderRules {
  readonly prefixes: readonly string[]
  /** 项目自有的定价页清单；`undefined` 按启用的语言各一份 */
  readonly pricingPages: readonly string[] | undefined
  /** 项目自有的登录类页面清单；`undefined` 按启用的语言各一份，`[]` 全部动态 */
  readonly authPages: readonly string[] | undefined
}

const PROJECT_RULES: PrerenderRules = {
  prefixes: PRERENDERED_PREFIXES,
  pricingPages: PROJECT_PRICING_PAGES,
  authPages: PROJECT_AUTH_PAGES,
}

/**
 * 某个部署目标的预渲染规则。自托管镜像预先构建、登录凭据与公开 key 启动时才从运行时环境读取，所以登录类页面不进它的清单
 * （openspec add-front-worker design 第 13 节）。
 */
export function prerenderRules(target: 'cloudflare' | 'node'): PrerenderRules {
  return target === 'node' ? { ...PROJECT_RULES, authPages: [] } : PROJECT_RULES
}

/** 本项目有没有由构建期生成的定价页；某一页是不是，用 `isPrerenderedPricingPage` */
export function isPricingPrerendered(
  { marketing, billing }: PrerenderConfig,
  { prefixes, pricingPages }: PrerenderRules = PROJECT_RULES,
): boolean {
  return (
    marketing.enabled &&
    billing.enabled &&
    prefixes.includes('/pricing') &&
    pricingPages?.length !== 0
  )
}

/** 构建期生成的全部定价页路径：构建入口、预渲染范围与产物检查只认这一份 */
export function prerenderedPricingPages(
  locales: readonly string[],
  defaultLocale: string,
  config: PrerenderConfig,
  rules: PrerenderRules = PROJECT_RULES,
): readonly string[] {
  if (!isPricingPrerendered(config, rules)) return []
  return (
    rules.pricingPages ?? locales.map((locale) => localePath('/pricing', locale, defaultLocale))
  )
}

/** `path`（访客看到的完整路径，带语言或站点前缀）是不是清单里的定价页：页面取数按它决定服务端读不读目录 */
export function isPrerenderedPricingPage(
  path: string,
  locales: readonly string[],
  defaultLocale: string,
  config: PrerenderConfig,
  rules: PrerenderRules = PROJECT_RULES,
): boolean {
  return prerenderedPricingPages(locales, defaultLocale, config, rules).includes(pathnameOf(path))
}

/** 构建期生成的全部登录类页面路径：构建入口、页面取数与产物检查只认这一份 */
export function prerenderedAuthPages(
  locales: readonly string[],
  defaultLocale: string,
  { marketing }: Pick<PrerenderConfig, 'marketing'>,
  { authPages }: PrerenderRules = PROJECT_RULES,
): readonly string[] {
  if (!marketing.enabled) return []
  return (
    authPages ??
    locales.flatMap((locale) => AUTH_PATHS.map((path) => localePath(path, locale, defaultLocale)))
  )
}

/** `path`（访客看到的完整路径）是不是清单里的登录类页面 */
export function isPrerenderedAuthPage(
  path: string,
  locales: readonly string[],
  defaultLocale: string,
  config: Pick<PrerenderConfig, 'marketing'>,
  rules: PrerenderRules = PROJECT_RULES,
): boolean {
  return prerenderedAuthPages(locales, defaultLocale, config, rules).includes(pathnameOf(path))
}

const pathnameOf = (path: string) => (path.split(/[?#]/)[0] ?? '').replace(/\/+$/, '') || '/'

/** 去掉开头的语言前缀，得到路由路径；`/guides/login` 这类只是末段同名的地址不变 */
export function routePath(path: string, locales: readonly string[]): string {
  const pathname = pathnameOf(path)
  const [, first = '', ...rest] = pathname.split('/')
  return prefixLocale(first, locales) ? `/${rest.join('/')}`.replace(/\/$/, '') || '/' : pathname
}

/** 去掉语言前缀后判断是否预渲染；`locales` 为模板配置中的全部语言 */
export function isPrerenderedPath(
  path: string,
  locales: readonly string[],
  config: PrerenderConfig,
  rules: PrerenderRules = PROJECT_RULES,
): boolean {
  if (!config.marketing.enabled) return false
  const pathname = pathnameOf(path)
  const pricing = isPricingPrerendered(config, rules)
  if (pricing && rules.pricingPages?.includes(pathname)) return true
  const delocalized = routePath(path, locales)
  if (delocalized === '/') return true
  // 链接里带参数的登录地址（?redirect=）不单独抓取：同名文件会被带参数的那一份覆盖
  if (rules.authPages ? rules.authPages.includes(pathname) : AUTH_PATHS.includes(delocalized))
    return !path.includes('?')
  return rules.prefixes.some(
    (prefix) =>
      (delocalized === prefix || delocalized.startsWith(`${prefix}/`)) &&
      // 项目写了自有清单时，定价页只认清单里的路径
      (prefix !== '/pricing' || (pricing && !rules.pricingPages)),
  )
}

/** 预渲染的入口页面：各语言首页、定价页与登录类页面（小写前缀，默认语言无前缀），其余页面由链接爬取得到 */
export function prerenderEntryPages(
  locales: readonly string[],
  defaultLocale: string,
  config: PrerenderConfig,
  rules: PrerenderRules = PROJECT_RULES,
): { path: string }[] {
  if (!config.marketing.enabled) return []
  return [
    ...locales.map((locale) => localePath('/', locale, defaultLocale)),
    ...prerenderedPricingPages(locales, defaultLocale, config, rules),
    ...prerenderedAuthPages(locales, defaultLocale, config, rules),
  ].map((path) => ({ path }))
}
