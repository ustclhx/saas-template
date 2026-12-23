import { FIRST_TOUCH_COOKIE, parseFirstTouch, readCookie } from '@saas/shared/analytics'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../paraglide/runtime.js', () => ({ getLocale: () => 'zh' }))

vi.mock('./clarity-gate.ts', () => ({ installClarityGate: vi.fn(), stopClarity: vi.fn() }))

import { templateConfig } from '../../server/template-config.ts'
import { stopClarity } from './clarity-gate.ts'
import { ensureFirstTouch, reloadTrackedPage, startClarity, trackEvent } from './track.ts'

type Queued = ((...args: unknown[]) => void) & { q?: unknown[][] }
let browser: { location: URL; plausible?: Queued }
let nav: { userAgent: string; doNotTrack: string | null }
let scripts: { id?: string; src?: string; textContent?: string; 'data-domain'?: string }[]
let cookie: string
let root: { inert: boolean }

const go = (path: string) => {
  browser.location = new URL(path, 'https://acme.example')
}
const queue = () => browser.plausible?.q ?? []

beforeEach(() => {
  cookie = ''
  scripts = []
  root = { inert: false }
  vi.useFakeTimers()
  browser = { location: new URL('https://acme.example/guides/x?utm_source=chatgpt&token=secret') }
  nav = { userAgent: 'Mozilla/5.0 (Macintosh)', doNotTrack: null }
  vi.stubGlobal('window', browser)
  vi.stubGlobal('navigator', nav)
  vi.stubGlobal('document', {
    referrer: '',
    documentElement: root,
    get cookie() {
      return cookie
    },
    set cookie(value: string) {
      cookie = value.split(';')[0] ?? ''
    },
    getElementById: (id: string) => scripts.find((script) => script.id === id) ?? null,
    createElement: () => ({
      setAttribute(this: Record<string, string>, name: string, value: string) {
        this[name] = value
      },
    }),
    head: { appendChild: (script: { id?: string; src?: string }) => scripts.push(script) },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('trackEvent', () => {
  it('首触只写一次，并随事件带上统一属性与脱敏 URL', () => {
    ensureFirstTouch()
    go('/pricing?utm_source=other')
    ensureFirstTouch()
    const touch = parseFirstTouch(readCookie(cookie, FIRST_TOUCH_COOKIE))
    expect(touch).toMatchObject({ source: 'chatgpt', landingPath: '/guides/x' })

    go('/reset-password?token=secret')
    trackEvent('page_view')
    trackEvent('checkout_start', { plan: 'pro' })
    expect(queue()).toEqual([
      [
        'pageview',
        {
          u: 'https://acme.example/reset-password',
          props: {
            source: 'chatgpt',
            landing_path: '/guides/x',
            locale: 'zh',
            plan: '(none)',
            device: 'desktop',
          },
        },
      ],
      [
        'checkout_start',
        {
          u: 'https://acme.example/reset-password',
          props: expect.objectContaining({ plan: 'pro' }),
        },
      ],
    ])
    expect(JSON.stringify(queue())).not.toContain('secret')
  })

  it('从分享页进站：页面浏览与字典事件都不带分享令牌，旧 Cookie 里的原始路径同样遮掉', () => {
    go('/zh/s/sample/RAW-TOKEN')
    ensureFirstTouch()
    expect(cookie).not.toContain('RAW-TOKEN')
    trackEvent('page_view')
    const touch = parseFirstTouch(readCookie(cookie, FIRST_TOUCH_COOKIE))
    cookie = `${FIRST_TOUCH_COOKIE}=${encodeURIComponent(
      JSON.stringify({ ...touch, landingPath: '/zh/s/sample/RAW-TOKEN' }),
    )}`
    go('/pricing')
    trackEvent('paywall_view')
    const sent = queue() as [string, { u: string; props: Record<string, string> }][]
    expect(sent.map(([name, { u, props }]) => [name, u, props.landing_path])).toEqual([
      ['pageview', 'https://acme.example/zh/s/:token', '/zh/s/:token'],
      ['paywall_view', 'https://acme.example/pricing', '/zh/s/:token'],
    ])
  })

  it('脚本加载前事件先进队列且限长，加载后直接交给脚本', () => {
    for (let i = 0; i < 150; i += 1) trackEvent('page_view')
    expect(queue().length).toBe(100)
    const loaded = vi.fn()
    browser.plausible = loaded as Queued
    trackEvent('paywall_view')
    expect(loaded).toHaveBeenCalledWith('paywall_view', expect.anything())
  })

  it('后台路径或 DNT 时不上报也不写 Cookie', () => {
    go('/admin/users')
    trackEvent('page_view')
    ensureFirstTouch()
    expect(queue()).toEqual([])
    expect(cookie).toBe('')

    go('/')
    nav.doNotTrack = '1'
    trackEvent('page_view')
    ensureFirstTouch()
    expect(queue()).toEqual([])
    expect(cookie).toBe('')
  })

  it('模板关闭分析时不上报也不写 Cookie', () => {
    const { features } = templateConfig
    Object.assign(templateConfig, { features: { ...features, analytics: false } })
    try {
      trackEvent('page_view')
      ensureFirstTouch()
      expect(queue()).toEqual([])
      expect(cookie).toBe('')
    } finally {
      Object.assign(templateConfig, { features })
    }
  })
})

describe('trackEvent 多站', () => {
  const config = (fallback = '') => ({
    id: 'saas-plausible',
    textContent: JSON.stringify({
      sites: { 'ganjiday.com': 'ganjiday.com', 'arcanumber.com': 'arcanumber.com' },
      fallback,
      scriptUrl: 'https://stats.example/js/script.manual.js',
    }),
  })
  const plausibleScripts = () => scripts.filter((script) => script.id === 'saas-plausible-script')

  it('按访问域名插入一次对应 site 的脚本，加载前的事件进队列等待补发', () => {
    scripts.push(config())
    browser.location = new URL('https://www.arcanumber.com/pricing')
    trackEvent('page_view')
    trackEvent('checkout_start', { plan: 'pro' })
    expect(plausibleScripts()).toEqual([
      expect.objectContaining({
        src: 'https://stats.example/js/script.manual.js',
        'data-domain': 'arcanumber.com',
      }),
    ])
    expect(queue().map((args) => args[0])).toEqual(['pageview', 'checkout_start'])
    // 脚本加载后接管 window.plausible，后续事件直接交给它。
    const loaded = vi.fn()
    browser.plausible = loaded as Queued
    trackEvent('paywall_view')
    expect(loaded).toHaveBeenCalledWith('paywall_view', expect.anything())
    expect(plausibleScripts()).toHaveLength(1)
  })

  it('另一个访问域名得到自己的 site', () => {
    scripts.push(config('fallback-site'))
    browser.location = new URL('https://ganjiday.com/')
    trackEvent('page_view')
    expect(plausibleScripts()[0]?.['data-domain']).toBe('ganjiday.com')
  })

  it('未登记域名退回兜底；无兜底时不插入脚本并清空队列', () => {
    scripts.push(config('fallback-site'))
    browser.location = new URL('https://xuanxue.workers.dev/')
    trackEvent('page_view')
    expect(plausibleScripts()[0]?.['data-domain']).toBe('fallback-site')

    scripts = [config()]
    browser.plausible = Object.assign(vi.fn(), { q: [['pageview', {}]] }) as Queued
    trackEvent('page_view')
    expect(plausibleScripts()).toEqual([])
    expect(queue()).toEqual([])
    expect(browser.plausible).not.toHaveBeenCalled()
  })
})

describe('reloadTrackedPage', () => {
  it('输出过 Cloudflare 脚本的文档站内进入带令牌的地址时整页重载；直接打开的与其他页面不动', () => {
    const reload = vi.fn()
    let opened = '/pricing'
    vi.stubGlobal('performance', {
      getEntriesByType: () => [{ name: `https://acme.example${opened}` }],
    })
    const at = (path: string) => {
      browser.location = Object.assign(new URL(path, 'https://acme.example'), { reload })
      reloadTrackedPage()
    }
    at('/zh/s/sample/T')
    // 守门代码在脚本前定义，脚本没下载完时值是 undefined
    Object.defineProperty(browser, '__cfBeacon', { get: () => undefined, configurable: true })
    at('/pricing')
    expect(reload).not.toHaveBeenCalled()
    at('/zh/s/sample/T')
    // 重载还没生效时同一地址不再重复；离开后再来才重新判断
    at('/zh/s/sample/T')
    expect(reload).toHaveBeenCalledTimes(1)
    at('/pricing')
    // 只变查询参数也算进入
    at('/pricing?token=T')
    expect(reload).toHaveBeenCalledTimes(2)
    // 预渲染页带着 ?token= 打开：重载后还是同一份 HTML，不能循环
    opened = '/?token=T'
    at('/?token=T')
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('发出重载后页面不可操作；离开就恢复，新文档迟迟不到则取消重载再恢复；没有这两家脚本时不动', () => {
    const reload = vi.fn()
    const stop = vi.fn()
    vi.stubGlobal('performance', {
      getEntriesByType: () => [{ name: 'https://acme.example/pricing' }],
    })
    Object.assign(browser, { stop })
    const at = (path: string) => {
      browser.location = Object.assign(new URL(path, 'https://acme.example'), { reload })
      reloadTrackedPage()
    }
    at('/reset-password?token=T')
    expect(root.inert).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    Object.defineProperty(browser, '__cfBeacon', { get: () => undefined, configurable: true })
    at('/pricing')
    at('/reset-password?token=T')
    expect(root.inert).toBe(true)
    at('/login')
    expect(root.inert).toBe(false)
    vi.runAllTimers()
    expect(stop).not.toHaveBeenCalled()

    at('/reset-password?token=T')
    stop.mockImplementation(() => expect(root.inert).toBe(true))
    vi.runAllTimers()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(stopClarity).toHaveBeenCalledTimes(1)
    expect(root.inert).toBe(false)
    // 放弃后同一地址不再重载
    at('/reset-password?token=T')
    expect(root.inert).toBe(false)
    expect(reload).toHaveBeenCalledTimes(2)
    at('/pricing')
  })
})

describe('startClarity', () => {
  it('默认关闭：未配置项目 ID 时任何页面都不加载', () => {
    startClarity('/')
    expect(scripts).toEqual([])
  })

  it('配置后只在公开页加载一次，应用区与 DNT 不加载', () => {
    const { analytics } = templateConfig
    Object.assign(templateConfig, { analytics: { ...analytics, clarityProjectId: 'abc123' } })
    go('/')
    try {
      startClarity('/app/personal/chat')
      expect(scripts).toEqual([])
      nav.doNotTrack = '1'
      startClarity('/')
      expect(scripts).toEqual([])
      nav.doNotTrack = null
      startClarity('/')
      startClarity('/pricing')
      expect(scripts.map((script) => script.src)).toEqual(['https://www.clarity.ms/tag/abc123'])
      // 已插入：进入应用区或带令牌的地址由 reloadTrackedPage 整页卸载
      const reload = vi.fn()
      vi.stubGlobal('performance', {
        getEntriesByType: () => [{ name: 'https://acme.example/pricing' }],
      })
      for (const [index, path] of ['/app/x', '/s/sample/T'].entries()) {
        browser.location = Object.assign(new URL(path, 'https://acme.example'), { reload })
        reloadTrackedPage()
        expect(reload).toHaveBeenCalledTimes(index + 1)
      }
      // 到过带令牌的地址后，这份文档不再启动
      scripts = []
      startClarity('/s/sample/T')
      go('/pricing')
      startClarity('/pricing')
      expect(scripts).toEqual([])
    } finally {
      Object.assign(templateConfig, { analytics })
    }
  })
})
