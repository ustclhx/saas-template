import { describe, expect, it } from 'vitest'
import { PVUV_SENSITIVE_PATHS, pvuvExclude, pvuvPathAllowed } from './pvuv-url.ts'

/**
 * f.js（https://www.pvuv.ai/f.js，2026-12-02 读取）把 data-exclude 的每一项转成正则的实现，原样照搬，
 * 不用自己写的规则代替：逗号分隔、去空白、转义 . + ^ $ { } ( ) | [ ] \、`*` 变成 `.*`，首尾锚定，只匹配 pathname。
 * 注意它不转义 `?`（模板的排除项里没有 `?`）。
 */
function fjsPattern(e: string): RegExp {
  return new RegExp(`^${e.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)
}
function fjsExcluded(exclude: string, pathname: string): boolean {
  return exclude
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)
    .map(fjsPattern)
    .some((pattern) => pattern.test(pathname))
}

const locales = ['en', 'zh']

describe('pvuv 敏感页', () => {
  it('应用区与敏感页（含语言前缀）不允许，普通公开页允许', () => {
    for (const path of [
      '/app',
      '/app/personal/chat/123',
      '/account',
      '/admin/users',
      '/api/auth/callback/google',
      '/reset-password',
      '/zh/reset-password',
      '/accept-invitation',
      '/login',
      '/en/login',
      '/register',
      '/forgot-password',
      '/verify-email',
      '/s/sample/PVUV-TOKEN',
      '/zh/s/sample/PVUV-TOKEN',
      '/%73/sample/PVUV-TOKEN',
      '/zh/%73/sample/PVUV-TOKEN',
      '/share-card/sample/PVUV-TOKEN.png',
      '/zh/Share-Card/sample/PVUV-TOKEN.png',
      '/share%2Dcard/sample/PVUV-TOKEN.png',
      '/zh/app/fake-space',
      '/zh/account',
      '/en/admin/users',
      '/ZH/APP/fake-space/',
      '/%61dmin/users',
      '/zh/%61pi/x',
      '/%ZZ/x',
      '//s/sample/PVUV-TOKEN',
      '///s/sample/PVUV-TOKEN',
      '//zh/s/sample/PVUV-TOKEN',
      '/zh//app/fake-space/',
      // 连续斜杠（开头或中间）整条按敏感处理，和无法解码的地址一样
      '/blog//post',
      '/pricing//',
      '//invite/ShortSecret',
    ])
      expect(pvuvPathAllowed(path, locales), path).toBe(false)
    for (const path of [
      '/',
      '/pricing',
      '/pricing/',
      '/zh/pricing',
      '/slides',
      '/blog/login-tips',
      '/apple',
      '/blog/tags/AI%2FML',
      '/blog/tags/AI%5CML',
    ])
      expect(pvuvPathAllowed(path, locales), path).toBe(true)
    // 衍生项目自定义的敏感前缀：单段与多段都整段比较（含语言前缀、编码与大小写变体），不误伤同名的其他路径
    const custom = [...PVUV_SENSITIVE_PATHS, '/members/settings', '/invite']
    for (const path of [
      '/members/settings',
      '/members/settings/billing',
      '/zh/members/settings/x',
      '/Members/%53ettings',
      '/invite',
      '/zh/invite/abc',
      '/INVITE/abc',
    ])
      expect(pvuvPathAllowed(path, locales, custom), path).toBe(false)
    // 固定段按「原文或解码后，小写或大写相等」任一成立即命中：`%41σ` 与 `%41Σ` 只有原文小写相等、`aσ` 只有解码后大写相等
    const sigma = [...PVUV_SENSITIVE_PATHS, '/%41Σ', '/100%']
    for (const path of [
      '/%41σ/x',
      '/%41Σ',
      '/aσ/x',
      '/AΣ/x',
      '/%61%CF%83',
      '/zh/%41ς/x',
      '/100%25/x',
    ])
      expect(pvuvPathAllowed(path, locales, sigma), path).toBe(false)
    expect(pvuvPathAllowed('/%41b/x', locales, sigma)).toBe(true)
    for (const path of ['/members', '/members/list', '/zh/members/settings-help', '/invites'])
      expect(pvuvPathAllowed(path, locales, custom), path).toBe(true)
    // 只认配置中的语言：未配置的前缀不剥离
    expect(pvuvPathAllowed('/fr/login', locales)).toBe(true)
  })

  it('data-exclude 按 f.js 的真实规则排除应用区与全部敏感页，不误伤普通公开页', () => {
    const exclude = pvuvExclude(locales)
    for (const path of [
      '/app',
      '/app/a/b/c',
      '/account',
      '/admin/users',
      '/api/health',
      ...PVUV_SENSITIVE_PATHS,
      ...PVUV_SENSITIVE_PATHS.map((path) => `/zh${path}`),
      '/s/sample/PVUV-TOKEN',
      '/en/s/sample/PVUV-TOKEN',
      '/reset-password/extra',
    ])
      expect(fjsExcluded(exclude, path), path).toBe(true)
    for (const path of ['/', '/apple', '/apps', '/pricing', '/zh/pricing', '/slides', '/blog/s/x'])
      expect(fjsExcluded(exclude, path), path).toBe(false)
    // 每个前缀两项：不带斜杠的本身与 `/前缀/*`；没有 ** 写法
    // f.js 的正则不忽略大小写：前缀本身区分大小写，`*` 通配的子路径任意大小写都排除
    expect(fjsExcluded(exclude, '/app/Demo')).toBe(true)
    expect(fjsExcluded(exclude, '/APP/demo')).toBe(false)
    expect(fjsExcluded(exclude, '/zh/app/demo')).toBe(false)
    expect(fjsExcluded(exclude, '/%61pp/demo')).toBe(false)
    expect(exclude.split(',')).toContain('/app')
    expect(exclude.split(',')).toContain('/app/*')
    expect(exclude).not.toContain('**')
  })

  it('data-exclude 的语言前缀用小写：f.js 区分大小写，zh-Hant 的实际地址是 /zh-hant', () => {
    const exclude = pvuvExclude(['en', 'zh-Hant'])
    expect(fjsExcluded(exclude, '/zh-hant/reset-password')).toBe(true)
    expect(fjsExcluded(exclude, '/zh-hant/s/sample/x')).toBe(true)
    expect(exclude).not.toContain('zh-Hant')
    expect(pvuvPathAllowed('/zh-hant/login', ['zh-Hant'])).toBe(false)
    // 路由不区分大小写：大小写不同的敏感路径同样不允许（data-exclude 区分大小写，由改写兜底）
    for (const path of ['/Reset-Password', '/LOGIN', '/zh-Hant/Login', '/S/sample/x'])
      expect(pvuvPathAllowed(path, ['en', 'zh-Hant']), path).toBe(false)
  })
})
