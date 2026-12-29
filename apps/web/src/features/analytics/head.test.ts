import { runInNewContext } from 'node:vm'
import { isTokenAddress } from '@saas/shared/route-path'
import { themeInitScript } from '@saas/ui'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../seo/origin.functions.ts', () => ({
  getSeoOrigin: vi.fn(),
}))
vi.mock('../admin/settings-announcement.functions.ts', () => ({ getAnnouncement: vi.fn() }))
vi.mock('../app-shell/impersonation-banner.tsx', () => ({ ImpersonationBanner: () => null }))
vi.mock('../app-shell/announcement-banner.tsx', () => ({ AnnouncementBanner: () => null }))
vi.mock('../i18n/language-controls.tsx', () => ({ LanguageControls: () => null }))

import { Route } from '../../routes/__root.tsx'
import { templateConfig } from '../../server/template-config.ts'
import { analyticsHeadScripts, cloudflareGuardScript } from './head.ts'

const site = { domain: 'acme-staging', scriptUrl: 'https://plausible.example/js/script.manual.js' }

describe('分析脚本页面 head', () => {
  it('Plausible 按环境注入本站 site，应用区加载，后台与接口不加载', () => {
    for (const pathname of ['/', '/zh/pricing', '/app/personal/chat', '/account'])
      expect(analyticsHeadScripts(pathname, templateConfig, site)).toEqual([
        { src: site.scriptUrl, defer: true, 'data-domain': 'acme-staging' },
      ])
    for (const pathname of ['/admin', '/admin/users', '/api/health'])
      expect(analyticsHeadScripts(pathname, templateConfig, site)).toEqual([])
    expect(analyticsHeadScripts('/', templateConfig, null)).toEqual([])
  })

  it('多站时只输出内联映射，不带 data-domain 的脚本，后台与接口同样不输出', () => {
    const multi = { ...site, domain: '', sites: { 'a.example': 'a', 'b.example': 'b</script>' } }
    for (const pathname of ['/', '/app/personal/chat']) {
      const scripts = analyticsHeadScripts(pathname, templateConfig, multi)
      expect(scripts).toEqual([
        { type: 'application/json', id: 'saas-plausible', children: expect.any(String) },
      ])
      const children = (scripts[0] as { children: string }).children
      expect(children).not.toContain('<')
      expect(JSON.parse(children)).toEqual({
        sites: multi.sites,
        fallback: '',
        scriptUrl: site.scriptUrl,
      })
      expect(JSON.stringify(scripts)).not.toContain('data-domain')
    }
    for (const pathname of ['/admin', '/api/health'])
      expect(analyticsHeadScripts(pathname, templateConfig, multi)).toEqual([])
  })

  it('默认页面 head 无 PostHog 或 beacon，只有主题内联脚本（不再输出首帧语言建议脚本）', async () => {
    const head = Route.options.head
    if (!head) throw new Error('Root head is missing')
    const inline = [{ children: themeInitScript() }]
    for (const pathname of ['/', '/zh/pricing', '/app/personal/chat', '/admin/users']) {
      const result = await head({ matches: [{ pathname }] } as Parameters<typeof head>[0])
      expect(result?.scripts).toEqual(inline)
      expect(JSON.stringify(result?.scripts)).not.toMatch(/posthog|beacon|locale-suggestion/i)
    }
  })

  it('有 token 时公开页面输出 defer beacon，应用与后台不输出', () => {
    const config = {
      ...templateConfig,
      analytics: { ...templateConfig.analytics, cloudflareToken: 'public-token' },
    }
    expect(analyticsHeadScripts('/zh/pricing', config)).toEqual([
      { children: cloudflareGuardScript() },
      {
        src: 'https://static.cloudflareinsights.com/beacon.min.js',
        defer: true,
        'data-cf-beacon': '{"token":"public-token","spa":false}',
      },
    ])
    for (const pathname of ['/app', '/account', '/admin', '/admin/users', '/api/health'])
      expect(analyticsHeadScripts(pathname, config)).toEqual([])
  })

  it('分享页不输出 Cloudflare 脚本，名字相近的页面照旧一个；到过带令牌地址的文档不输出', () => {
    const config = {
      ...templateConfig,
      analytics: { ...templateConfig.analytics, cloudflareToken: 'public-token' },
    }
    const beacons = (pathname: string, allowed?: boolean) =>
      analyticsHeadScripts(pathname, config, null, null, pathname, allowed).filter(
        (script) => 'data-cf-beacon' in script,
      ).length
    for (const path of [
      '/s/sample/T',
      '/zh/S/sample/T',
      '/%73/sample/T',
      '/share-card/sample/T.png',
    ])
      expect(beacons(path), path).toBe(0)
    for (const path of ['/', '/zh/pricing', '/samples/s']) expect(beacons(path), path).toBe(1)
    expect(beacons('/', false)).toBe(0)
  })
})

describe('Cloudflare 守门代码', () => {
  /** 在独立环境里执行守门代码，返回可换地址的 window */
  const guarded = (pathname: string, search = '') => {
    const listeners: (() => void)[] = []
    const window: Record<string, unknown> & { location: { pathname: string; search: string } } = {
      location: { pathname, search },
      addEventListener: (_name: string, listener: () => void) => listeners.push(listener),
    }
    window.window = window
    const run = () => runInNewContext(cloudflareGuardScript(), window)
    run()
    return {
      window,
      run,
      go: (path: string) => {
        window.location = { pathname: path, search: '' }
        for (const listener of listeners) listener()
      },
    }
  }
  const active = (window: Record<string, unknown>) => {
    window.__cfBeacon = { token: 'x' }
    return window.__cfBeacon !== undefined
  }

  it('可以安全放进内联 script：一行、不含尖括号', () => {
    expect(cloudflareGuardScript()).not.toMatch(/[<\n]/)
  })

  it('路径判断与 isTokenAddress 完全一致：语言前缀、编码、点段、反斜杠、空段的全部组合', () => {
    const parts = [
      's',
      'S',
      '\u017f',
      '%73',
      '%2573',
      'share-card',
      'Share%2Dcard',
      'zh',
      'zh-Hant',
      'pricing',
      'x%2F..%2Fs',
      'x%2F..',
      's%2F..',
      '%252e%252e',
      '..%5Cs',
      '.',
      '..',
      '',
      '%ZZ',
      '%C0',
      '2027流年',
    ]
    // 一个守门环境反复换地址太慢也会记住结果，每条地址单独执行
    const paths = [
      ...parts.flatMap((a) => parts.flatMap((b) => [`/${a}`, `/${a}/${b}`, `/${a}/${b}/T`])),
      ...parts.flatMap((a) => parts.map((b) => `/x/${a}/${b}/T`)),
      // 审查点名的两种写法，与解不到底的多重编码
      '/x%2F..%2Fs/sample/T',
      '/x/%252e%252e/s/sample/T',
      `/%${'25'.repeat(9)}73/T`,
      `/%${'25'.repeat(12)}73/T`,
    ]
    const wrong = [...new Set(paths)].filter(
      (path) => active(guarded(path).window) === isTokenAddress(path),
    )
    expect(wrong).toEqual([])
    expect(isTokenAddress('/x%2F..%2Fs/sample/T')).toBe(true)
    expect(isTokenAddress('/x/%252e%252e/s/sample/T')).toBe(true)
  }, 60_000)

  it('查询参数判断与 isTokenAddress 一致', () => {
    for (const [address, expected] of [
      ['/reset-password?token=T', true],
      ['/reset-password?error=INVALID_TOKEN', false],
      ['/zh/accept-invitation?id=1', true],
      ['/login?redirect=%2Faccept-invitation%3Fid%3D1', true],
      ['/login?redirect=%252Faccept-invitation%253Fid%253D1', true],
      ['/login?redirect=%2Fzh%2Fs%2Fsample%2FT', true],
      ['/login?redirect=%2Fapp%2Fdemo%2Fchat%2Fcontext%3Ftoken%3DT', true],
      [
        '/login?redirect=%2Fapp%2Fdemo%2Fbilling-return%3Fprovider%3Dstripe%26providerRef%3Dcs_1',
        true,
      ],
      ['/login?redirect=%2Fapp', false],
      ['/app/demo/chat/context?token=T', true],
      ['/app/demo/billing-return?provider=stripe&providerRef=cs_1', true],
      ['/app/demo/billing-return?provider=paypal&subscription_id=I-1', true],
      ['/app/demo/billing-return?provider=paypal&ba_token=BA-1', true],
      ['/app/demo/billing-return?provider=paypal&canceled=true', false],
      ['/pricing?utm_source=x&id=1', false],
      ['/pricing?q=100%', false],
    ] as const) {
      const { pathname, search } = new URL(address, 'https://acme.example')
      expect(isTokenAddress(pathname, search), address).toBe(expected)
      expect(!active(guarded(pathname, search).window), address).toBe(expected)
    }
  })

  it('到过带令牌的地址就一直读不到配置，再执行一次也不恢复', () => {
    const { window, run, go } = guarded('/pricing')
    expect(active(window)).toBe(true)
    run()
    expect(window.__cfBeacon).toEqual({ token: 'x' })
    go('/zh/s/sample/T')
    expect(active(window)).toBe(false)
    // 快速后退又前进：没人读取也要记住
    const quick = guarded('/pricing')
    quick.go('/s/sample/T')
    quick.go('/pricing')
    quick.run()
    expect(active(quick.window)).toBe(false)
  })
})
