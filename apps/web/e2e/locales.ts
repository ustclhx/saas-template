import templateConfig from '../../../template.config.ts'
import { activeLocales } from '../scripts/i18n-project.ts'

// 实际启用（编译）的语言：关多语言的项目只编译默认语言，其他配置语言的前缀返回 404。
// 按语言枚举页面、地图和图片的用例一律用这里的列表，不直接读 templateConfig.i18n.locales。
export const i18nEnabled = templateConfig.i18n.enabled !== false
export const defaultLocale: string = templateConfig.i18n.defaultLocale
export const enabledLocales: readonly string[] = activeLocales(templateConfig.i18n)
export const otherLocales = enabledLocales.filter((locale) => locale !== defaultLocale)
/** 配置了但未启用的语言（只在关多语言时非空） */
export const disabledLocales = templateConfig.i18n.locales.filter(
  (locale) => !enabledLocales.includes(locale),
)
/** 某语言下的公开页地址：默认语言无前缀 */
export const localePath = (locale: string, path: string) =>
  locale === defaultLocale ? path : `/${locale}${path === '/' ? '' : path}`
