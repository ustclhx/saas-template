import { APP_AREA_PREFIXES } from '../i18n/app-area.ts'
import { localePrefix } from '../i18n/locale-url.ts'
import { PROJECT_PRIVATE_PATHS } from './private-paths.project.ts'

/**
 * 不让搜索与 AI 爬虫进的路径，全站只在这里写一份（不带语言前缀）：robots.txt 的 Disallow、页面的 robots 标签、
 * 响应头 X-Robots-Tag 与上线检查 scripts/check-geo.mjs 都用它。项目自己的入口写进 private-paths.project.ts。
 * 构建脚本也引用这里，因此不引用任何运行时模块。
 */
export const PRIVATE_PATHS: readonly string[] = [
  ...APP_AREA_PREFIXES,
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
  '/accept-invitation',
  ...PROJECT_PRIVATE_PATHS,
]

/** 分享页与分享卡片：社交平台要能抓到，是否收录由响应的 noindex 决定。卡片地址不带语言前缀 */
export const SHARE_PAGE_PATH = '/s'
export const SHARE_CARD_PATH = '/share-card'

interface I18n {
  readonly enabled: boolean
  readonly locales: readonly string[]
}

/** 页面地址可能带的语言前缀，含无前缀与会跳转的默认语言前缀 */
export function pathPrefixes({ enabled, locales }: I18n): string[] {
  return ['', ...(enabled ? locales.map((locale) => `/${localePrefix(locale)}`) : [])]
}

/** 各语言前缀下的全部私有路径 */
export function localizedPrivatePaths(i18n: I18n): string[] {
  return pathPrefixes(i18n).flatMap((prefix) => PRIVATE_PATHS.map((path) => `${prefix}${path}`))
}

export function isUnderPath(pathname: string, paths: readonly string[]): boolean {
  return paths.some((path) => pathname === path || pathname.startsWith(`${path}/`))
}
