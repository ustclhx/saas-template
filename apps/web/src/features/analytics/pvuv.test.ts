import { pvuvSite } from '@saas/config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../paraglide/runtime.js', () => ({ getLocale: () => 'en' }))

import { templateConfig } from '../../server/template-config.ts'
import { analyticsHeadScripts } from './head.ts'
import { loadPvuv, PVUV_CONFIG_ID, PVUV_EXCLUDE, pvuvHeadScript } from './pvuv.ts'
import { resetPvuvTransportGuardForTest } from './pvuv-transport.ts'
import { startPvuv, trackEvent } from './track.ts'

type Element = {
  id?: string
  src?: string
  defer?: boolean
  textContent?: string
  attrs: Record<string, string>
}
type Queued = ((...args: unknown[]) => void) & { q?: unknown[][] }

let browser: { location: URL; pvuv?: Queued; plausible?: Queued }
let nav: { userAgent: string; doNotTrack: string | null; globalPrivacyControl?: boolean }
let elements: Element[]

const single = pvuvSite('plausible', { PVUV_SITE: 'site_single' })
const multi = pvuvSite('plausible', {
  PVUV_SITE: 'site_fallback',
  PVUV_SITES: 'a.example=site_a,b.example=site_b',
})

/** 把头部输出放进假 DOM，模拟 SSR HTML 中的 #saas-pvuv */
function render(pathname: string, pvuv: typeof single) {
  for (const script of pvuvHeadScript(pathname, pvuv))
    elements.push({ id: script.id, textContent: script.children, attrs: {} })
}

const go = (url: string) => {
  browser.location = new URL(url)
}
const inserted = () => elements.filter((element) => element.src)
const queue = () => browser.pvuv?.q ?? []

beforeEach(() => {
  elements = []
  browser = { location: new URL('https://a.example/') }
  nav = { userAgent: 'Mozilla/5.0 (Macintosh)', doNotTrack: null }
  vi.stubGlobal(
    'window',
    Object.assign(browser, { requestIdleCallback: (run: () => void) => run() }),
  )
  vi.stubGlobal('navigator', nav)
  // 上报改写闸包住全局 fetch；用替身，测试结束由 unstubAllGlobals 还原
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('real')),
  )
  vi.stubGlobal('location', { href: 'https://a.example/' })
  // 传输闸会包住 WebSocket / EventSource；测试中置空，避免改动 Node 的全局实现
  vi.stubGlobal('WebSocket', undefined)
  vi.stubGlobal('EventSource', undefined)
  resetPvuvTransportGuardForTest()
  vi.stubGlobal('document', {
    referrer: '',
    cookie: '',
    getElementById: (id: string) => elements.find((element) => element.id === id) ?? null,
    createElement: () => ({
      attrs: {},
      setAttribute(this: Element, name: string, value: string) {
        this.attrs[name] = value
      },
    }),
    head: { appendChild: (element: Element) => elements.push(element) },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('pvuv 头部配置', () => {
  it('未配置时 head 输出与引入 pvuv 前相同', () => {
    const plausible = { domain: 'acme', scriptUrl: 'https://p.example/js/script.manual.js' }
    for (const pathname of ['/', '/zh/pricing', '/app/personal'])
      for (const pvuv of [undefined, null])
        expect(analyticsHeadScripts(pathname, templateConfig, plausible, pvuv)).toEqual(
          analyticsHeadScripts(pathname, templateConfig, plausible),
        )
    expect(pvuvHeadScript('/', null)).toEqual([])
    expect(pvuvSite('plausible', {})).toBeNull()
  })

  it('公开页面输出不执行的 JSON，应用区、后台、接口与敏感页（含语言前缀）不输出', () => {
    const scripts = pvuvHeadScript('/pricing', multi)
    expect(scripts).toEqual([
      { type: 'application/json', id: PVUV_CONFIG_ID, children: expect.any(String) },
    ])
    expect(JSON.parse(scripts[0]?.children ?? '')).toEqual({
      sites: { 'a.example': 'site_a', 'b.example': 'site_b' },
      fallback: 'site_fallback',
      scriptUrl: 'https://www.pvuv.ai/f.js',
      api: 'https://in.pvuv.ai',
      exclude: PVUV_EXCLUDE,
    })
    for (const pathname of [
      '/app',
      '/app/personal/chat',
      '/account',
      '/admin/users',
      '/api/x',
      '/reset-password',
      '/zh/reset-password',
      '/accept-invitation',
      '/login',
      '/en/register',
      '/forgot-password',
      '/verify-email',
      '/s/sample/PVUV-TOKEN',
      '/zh/s/sample/PVUV-TOKEN',
    ])
      expect(pvuvHeadScript(pathname, multi)).toEqual([])
    for (const pathname of ['/', '/zh/pricing', '/slides', '/blog/login-tips'])
      expect(pvuvHeadScript(pathname, multi)).toHaveLength(1)
    expect(analyticsHeadScripts('/', templateConfig, null, single)).toEqual(
      pvuvHeadScript('/', single),
    )
  })

  it('404 页按访客实际请求的路径判断：路由路径是 `/` 时，敏感地址与应用区仍不输出', () => {
    const single = { fallback: 'site_x', sites: {} }
    for (const path of [
      '/s',
      '/s/sample',
      '/share-card/sample/x.png',
      '/zh/app/x',
      '/admin/x',
      '/s%2Fsample%2Fx',
    ])
      expect(analyticsHeadScripts('/', templateConfig, null, single, path), path).toEqual([])
    for (const path of ['/__not-found', '/zh/__not-found', '/missing'])
      expect(analyticsHeadScripts('/', templateConfig, null, single, path), path).toHaveLength(1)
  })

  it('转义 `<`，内容不能提前结束 script', () => {
    const scripts = pvuvHeadScript('/', { fallback: '', sites: { 'a.example': 'x</script>' } })
    expect(scripts[0]?.children).not.toContain('<')
  })
})

describe('startPvuv', () => {
  it('等到空闲才加载分包，期间导航共用一次初始化，产品事件照常排队', async () => {
    render('/', single)
    const idle = vi.fn<(run: () => void, options: IdleRequestOptions) => void>()
    Object.assign(browser, { requestIdleCallback: idle })
    const load = vi.fn(() => import('./pvuv-loader.ts'))
    const original = globalThis.fetch
    const first = loadPvuv('/', load)
    go('https://a.example/pricing')
    const second = loadPvuv('/pricing', load)
    trackEvent('checkout_start')
    expect(queue()).toHaveLength(1)
    expect(idle).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { timeout: 4000 })
    expect(load).not.toHaveBeenCalled()
    expect(globalThis.fetch).toBe(original)
    expect(inserted()).toEqual([])

    idle.mock.calls[0]?.[0]()
    expect(await Promise.all([first, second])).toEqual([true, false])
    expect(load).toHaveBeenCalledTimes(1)
    expect(inserted()).toHaveLength(1)
    expect(queue()).toHaveLength(1)
  })

  it.each(['loading', 'complete'])('没有空闲回调时从 load 后计时（%s）', async (readyState) => {
    vi.useFakeTimers()
    const events = new EventTarget()
    Object.assign(document, { readyState })
    Object.assign(browser, {
      requestIdleCallback: undefined,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    })
    render('/', single)
    const load = vi.fn(() => import('./pvuv-loader.ts'))
    const pending = loadPvuv('/', load)
    if (readyState === 'loading') {
      await vi.advanceTimersByTimeAsync(2000)
      expect(load).not.toHaveBeenCalled()
      events.dispatchEvent(new Event('load'))
    }
    await vi.advanceTimersByTimeAsync(1499)
    expect(load).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toBe(true)
    expect(load).toHaveBeenCalledTimes(1)
    expect(inserted()).toHaveLength(1)
  })

  it.each([
    ['load 在第 5 秒才触发时，第 4 秒开始加载', 5000, 4000],
    ['load 很早时仍按 load 后 1.5 秒', 300, 1800],
  ])('没有空闲回调：%s', async (_name, loadAt, startAt) => {
    vi.useFakeTimers()
    const events = new EventTarget()
    const remove = vi.spyOn(events, 'removeEventListener')
    Object.assign(document, { readyState: 'loading' })
    Object.assign(browser, {
      requestIdleCallback: undefined,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    })
    render('/', single)
    const load = vi.fn(() => import('./pvuv-loader.ts'))
    const pending = loadPvuv('/', load)
    setTimeout(() => events.dispatchEvent(new Event('load')), loadAt)
    await vi.advanceTimersByTimeAsync(startAt - 1)
    expect(load).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(load).toHaveBeenCalledTimes(1)
    expect(await pending).toBe(true)
    // 只放行一次：另一路计时到点或 load 晚到都不再触发，监听已移除
    await vi.advanceTimersByTimeAsync(10_000)
    expect(load).toHaveBeenCalledTimes(1)
    expect(inserted()).toHaveLength(1)
    expect(remove).toHaveBeenCalledWith('load', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('单站：插入一次 f.js，带 data-site / data-api / data-exclude', async () => {
    render('/', single)
    // 分包加载期间的第二次调用不重复加载；加载完成后按 id 去重
    expect(await Promise.all([startPvuv('/'), startPvuv('/pricing')])).toEqual([true, false])
    expect(await startPvuv('/')).toBe(false)
    expect(inserted()).toEqual([
      {
        setAttribute: expect.any(Function),
        id: 'saas-pvuv-script',
        defer: true,
        src: 'https://www.pvuv.ai/f.js',
        attrs: {
          'data-site': 'site_single',
          'data-api': 'https://in.pvuv.ai',
          'data-exclude': PVUV_EXCLUDE,
        },
      },
    ])
  })

  it('多站按访问域名选择 site，带 www. 与端口的域名同样命中', async () => {
    for (const [url, site] of [
      ['https://a.example/', 'site_a'],
      ['https://www.b.example:8443/pricing', 'site_b'],
      ['https://preview.workers.dev/', 'site_fallback'],
    ] as const) {
      elements = []
      go(url)
      render(browser.location.pathname, multi)
      await startPvuv(browser.location.pathname)
      expect(inserted().map((element) => element.attrs['data-site'])).toEqual([site])
    }
  })

  it('未登记域名且没有兜底时不插入', async () => {
    go('https://preview.workers.dev/')
    render('/', pvuvSite('plausible', { PVUV_SITES: 'a.example=site_a' }))
    await startPvuv('/')
    expect(inserted()).toEqual([])
  })

  it('插入 f.js 之前安装上报改写闸：按本站配置改写地址字段，无法改写的请求丢弃', async () => {
    const original = vi.mocked(globalThis.fetch)
    render('/', multi)
    await startPvuv('/')
    expect(globalThis.fetch).not.toBe(original)
    const body = JSON.stringify({
      s: 'site_a',
      e: 'pageview',
      u: 'https://a.example/pricing?utm_source=news&email=x%40example.com#r=PVUV-TOKEN',
      // 多站映射里的其他主机（含 www.）也算本站：保留脱敏路径
      r: 'https://www.b.example/s/sample/PVUV-TOKEN?x=1',
      ft: { r: 'https://search.example/q?token=PVUV-TOKEN' },
    })
    await globalThis.fetch('https://in.pvuv.ai/in', { method: 'POST', body })
    expect(original).toHaveBeenCalledTimes(1)
    const [url, init] = original.mock.calls[0] ?? []
    expect(url).toBe('https://in.pvuv.ai/in')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      u: 'https://a.example/pricing?utm_source=news',
      r: 'https://www.b.example/s/:token',
      ft: { r: 'https://search.example' },
    })
    expect(String(init?.body)).not.toMatch(/PVUV-TOKEN|example\.com|#/)
    // 结构不符（不是事件对象）：整条丢弃
    const dropped = await globalThis.fetch('https://in.pvuv.ai/in', {
      method: 'POST',
      body: '{"u":"/x"}',
    })
    expect(dropped.status).toBe(204)
    expect(original).toHaveBeenCalledTimes(1)
    expect(await (await globalThis.fetch('/api/health')).text()).toBe('real')
  })

  it('传输闸安装中途失败或未生效时不插入 f.js；之后重试补装成功再插入', async () => {
    render('/', single)
    // sendBeacon 所在对象被冻结：包装赋值抛错，安装半途中止
    vi.stubGlobal('navigator', Object.freeze({ ...nav, sendBeacon: () => true }))
    await startPvuv('/')
    expect(inserted()).toEqual([])
    vi.stubGlobal('navigator', { ...nav, sendBeacon: () => true })
    await startPvuv('/pricing')
    expect(inserted()).toHaveLength(1)
  })

  it('分包加载失败时不插入 f.js、不转发事件；下次路由变化时重试', async () => {
    render('/', single)
    const original = globalThis.fetch
    const failing = vi.fn(() => Promise.reject(new Error('chunk load failed')))
    expect(await loadPvuv('/', failing)).toBe(false)
    expect(failing).toHaveBeenCalledTimes(1)
    expect(inserted()).toEqual([])
    for (let i = 0; i < 150; i += 1) trackEvent('checkout_start')
    expect(browser.pvuv).toBeUndefined()
    expect(globalThis.fetch).toBe(original)
    // 重试：分包可用时照常安装传输闸并插入
    expect(await startPvuv('/pricing')).toBe(true)
    expect(inserted()).toHaveLength(1)
  })

  it('分包加载期间的事件先排队（上限 100）：插入 f.js 后保留，加载失败时整个丢掉、之后不再转发', async () => {
    render('/', single)
    const loading = startPvuv('/')
    trackEvent('checkout_start')
    expect(await loading).toBe(true)
    expect(queue()).toHaveLength(1)

    elements = []
    delete browser.pvuv
    render('/', single)
    const failing = loadPvuv('/', () => Promise.reject(new Error('chunk load failed')))
    for (let i = 0; i < 150; i += 1) trackEvent('checkout_start')
    expect(queue()).toHaveLength(100)
    expect(await failing).toBe(false)
    expect(inserted()).toEqual([])
    expect(browser.pvuv).toBeUndefined()
    trackEvent('checkout_start')
    expect(browser.pvuv).toBeUndefined()
  })

  it('等待空闲或加载分包期间跳进敏感页或应用区：不插入 f.js，回到公开页可重试', async () => {
    render('/', single)
    const load = vi.fn(() => import('./pvuv-loader.ts'))
    const loading = loadPvuv('/', load)
    go('https://a.example/reset-password?token=PVUV-TOKEN')
    expect(await loading).toBe(false)
    expect(load).not.toHaveBeenCalled()
    go('https://a.example/')
    expect(
      await loadPvuv('/', () => {
        go('https://a.example/app/personal')
        return import('./pvuv-loader.ts')
      }),
    ).toBe(false)
    expect(inserted()).toEqual([])
    go('https://a.example/pricing')
    expect(await startPvuv('/pricing')).toBe(true)
  })

  it('不需要插入时不加载分包：未配置、应用区 / 敏感页、解析不到 site、已插入', async () => {
    const load = vi.fn(() => import('./pvuv-loader.ts'))
    await loadPvuv('/', load)
    render('/', pvuvSite('plausible', { PVUV_SITES: 'b.example=site_b' }))
    await loadPvuv('/', load)
    elements = []
    render('/', single)
    await loadPvuv('/app/personal', load)
    await loadPvuv('/reset-password', load)
    expect(load).not.toHaveBeenCalled()
    expect(await loadPvuv('/', load)).toBe(true)
    expect(await loadPvuv('/pricing', load)).toBe(false)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('应用区路径、敏感页、DNT、GPC 与 features.analytics=false 时不插入', async () => {
    render('/', single)
    await startPvuv('/app/personal')
    await startPvuv('/reset-password')
    await startPvuv('/zh/s/sample/PVUV-TOKEN')
    nav.doNotTrack = '1'
    await startPvuv('/')
    nav.doNotTrack = null
    nav.globalPrivacyControl = true
    await startPvuv('/')
    nav.globalPrivacyControl = false
    const { features } = templateConfig
    Object.assign(templateConfig, { features: { ...features, analytics: false } })
    try {
      await startPvuv('/')
    } finally {
      Object.assign(templateConfig, { features })
    }
    expect(inserted()).toEqual([])
    // 头部没有配置（未配置 pvuv 的部署）时同样不插入
    elements = []
    await startPvuv('/')
    expect(inserted()).toEqual([])
  })
})

describe('trackEvent 转发给 pvuv', () => {
  it('已插入 f.js 的公开页面转发产品事件，加载前入队；page_view 不转发；从不 identify', async () => {
    render('/', single)
    await startPvuv('/')
    trackEvent('page_view')
    trackEvent('checkout_start', { plan: 'pro' })
    expect(queue()).toEqual([
      ['event', 'checkout_start', expect.objectContaining({ plan: 'pro', locale: 'en' })],
    ])
    expect(inserted()).toHaveLength(1)
    expect(JSON.stringify(queue())).not.toMatch(/identify|user_?id/i)
  })

  it('队列上限 100 条', async () => {
    render('/', single)
    await startPvuv('/')
    for (let i = 0; i < 150; i += 1) trackEvent('checkout_start')
    expect(queue()).toHaveLength(100)
  })

  it('客户端跳进敏感页或应用区后不转发（f.js 已加载也一样）', async () => {
    render('/', single)
    await startPvuv('/')
    for (const path of [
      '/reset-password?token=PVUV-TOKEN',
      '/zh/login?redirect=x',
      '/app/personal',
    ]) {
      go(`https://a.example${path}`)
      trackEvent('checkout_start')
    }
    expect(queue()).toEqual([])
  })

  it('应用区、DNT、未配置、未插入 f.js 或解析不到 site 时不转发', () => {
    render('/', single)
    trackEvent('checkout_start')
    expect(browser.pvuv).toBeUndefined()
    go('https://a.example/app/personal')
    trackEvent('checkout_start')
    go('https://a.example/')
    nav.doNotTrack = '1'
    trackEvent('checkout_start')
    nav.doNotTrack = null
    expect(browser.pvuv).toBeUndefined()

    elements = []
    trackEvent('checkout_start')
    expect(browser.pvuv).toBeUndefined()

    go('https://other.example/')
    render('/', pvuvSite('plausible', { PVUV_SITES: 'a.example=site_a' }))
    trackEvent('checkout_start')
    expect(browser.pvuv).toBeUndefined()
    expect(inserted()).toEqual([])
  })
})
