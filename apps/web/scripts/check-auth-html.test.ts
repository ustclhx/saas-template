import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { defineTemplateConfig } from '@saas/config'
import { afterEach, describe, expect, it } from 'vitest'
import type { PrerenderRules } from '../src/features/marketing/prerender.ts'
import { authOptions, checkAuthHtml, environmentProblems } from './check-auth-html.mjs'

const KEY = '0x4AAAAAAAexample'
const TEST_KEY = '1x00000000000000000000AA'
const base = {
  app: { name: 'Test', url: 'https://example.com', supportEmail: 'support@example.com' },
  i18n: { enabled: true, locales: ['en', 'zh'], defaultLocale: 'en' },
}
const config = defineTemplateConfig({ ...base, auth: { oauth: ['google'] } })
// 固定规则：不随项目自己的预渲染选择变化
const rules: PrerenderRules = { prefixes: [], pricingPages: [], authPages: undefined }

/** 与构建产物里的写法相同（TanStack Start 1.168 的水合数据） */
const page = ({ oauth = '$R[17]=["google"]', key = `"${KEY}"`, extra = '' } = {}) =>
  `<html><body><h1>Sign in</h1><script>$_TSR.x($R[16]={emailPassword:!0,emailOtp:!0,magicLink:!1,oauth:${oauth},turnstileSiteKey:${key}${extra}},ssr:!0)</script></body></html>`
const pages = (html = page()) =>
  Object.fromEntries(
    ['', 'zh/'].flatMap((prefix) =>
      ['login', 'register', 'forgot-password'].map((name) => [`${prefix}${name}.html`, html]),
    ),
  )

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function check(
  files: Record<string, string>,
  options: Partial<Parameters<typeof checkAuthHtml>[2]> = {},
  target = config,
) {
  const dir = mkdtempSync(join(tmpdir(), 'auth-html-'))
  dirs.push(dir)
  for (const [file, html] of Object.entries({ 'index.html': '<h1>Home</h1>', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), html)
  }
  return checkAuthHtml(dir, target, { rules, siteKey: KEY, ...options }).join('\n')
}

describe('预渲染登录类页面的产物检查', () => {
  it('与清单、模板配置和所选环境一致时通过', () => {
    expect(check(pages(), { production: true })).toBe('')
    expect(authOptions(page())).toEqual({
      emailPassword: true,
      emailOtp: true,
      magicLink: false,
      oauth: ['google'],
      turnstileSiteKey: KEY,
    })
    const off = defineTemplateConfig({ ...base, auth: { oauth: [], turnstile: false } })
    expect(check(pages(page({ oauth: '$R[17]=[]', key: 'null' })), {}, off)).toBe('')
  })

  it.each([
    [
      '凭空多出按钮',
      page({ oauth: '$R[17]=["google","github"]' }),
      /oauth 是 \["google","github"\]/,
    ],
    ['少了按钮', page({ oauth: '$R[17]=[]' }), /oauth 是 \[\]，应为 \["google"\]/],
    ['key 不是所选环境的', page({ key: '"0x4other"' }), /turnstileSiteKey 是 "0x4other"/],
    ['带上了上次使用', page({ extra: ',lastMethod:"google"' }), /多了 lastMethod/],
    ['没有登录选项', '<h1>Sign in</h1>', /没有登录选项/],
  ])('%s时失败', (_name, html, problem) => {
    expect(check({ ...pages(), 'zh/login.html': html })).toMatch(problem)
  })

  it('序列化写法认不出时报错，不当成没有问题', () => {
    expect(() => check({ ...pages(), 'login.html': page({ key: 'new X("a")' }) })).toThrow('认不出')
  })

  it('正式环境的任何页面出现官方测试 key 都失败，其他环境可以用', () => {
    const files = pages(page({ key: `"${TEST_KEY}"` }))
    expect(check(files, { siteKey: TEST_KEY })).toBe('')
    expect(check(files, { siteKey: TEST_KEY, production: true })).toContain(
      'login.html：正式环境的页面里有人机验证的官方测试 key',
    )
    const elsewhere = { ...pages(), 'blog/a.html': '<p>2x00000000000000000000AB</p>' }
    expect(check(elsewhere, { production: true })).toMatch(/^blog\/a\.html：.*测试 key$/)
  })

  it('公开文章的末段与登录类页面同名：两种构建都通过', () => {
    const articles = Object.fromEntries(
      ['guides/login', 'zh/guides/register', 'guides/reset-password', 'blog/verify-email'].map(
        (path) => [`${path}.html`, '<h1>How to</h1>'],
      ),
    )
    expect(check({ ...pages(), ...articles }, { production: true })).toBe('')
    expect(check(articles, { rules: { ...rules, authPages: [] }, siteKey: undefined })).toBe('')
  })

  it('产物的环境与这次要求的不同就报出', () => {
    expect(environmentProblems('production', 'production')).toEqual([])
    expect(environmentProblems(undefined, undefined)).toEqual([])
    expect(environmentProblems('production', 'staging').join()).toContain('按 staging 构建')
    expect(environmentProblems(undefined, 'staging')).toHaveLength(1)
    expect(environmentProblems('production', undefined)).toHaveLength(1)
  })

  it('配置里没有 key 时说明原因', () => {
    expect(check(pages(), { siteKey: undefined })).toContain('没有 TURNSTILE_SITE_KEY')
  })

  it('少一份、多一份、生成了带令牌的页面都失败；自托管规则下一份都不能有', () => {
    const { 'zh/register.html': _, ...partial } = pages()
    expect(check(partial)).toBe('zh/register.html：在清单里，却没有生成')
    expect(check({ ...pages(), 'east/login.html': page() })).toMatch(/^east\/login\.html：不在/)
    expect(check({ ...pages(), 'east/signin.html': page() })).toMatch(/^east\/signin\.html：不在/)
    expect(check({ ...pages(), 'reset-password.html': '<h1>x</h1>' })).toContain('带令牌')
    expect(check({ ...pages(), 'zh/verify-email.html': '<h1>x</h1>' })).toContain('带令牌')
    const none = { rules: { ...rules, authPages: [] } }
    expect(check({}, none)).toBe('')
    expect(check({ 'login.html': page() }, none)).toMatch(/^login\.html：不在/)
    expect(check({ 'zh/login.html': '<h1>x</h1>' }, none)).toMatch(/^zh\/login\.html：不在/)
    const own = { rules: { ...rules, authPages: ['/login', '/east/login'] } }
    expect(check({ 'login.html': page(), 'east/login.html': page() }, own)).toBe('')
  })
})
