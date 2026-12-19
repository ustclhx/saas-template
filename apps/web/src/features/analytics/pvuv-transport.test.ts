// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rewritePvuvReport } from './pvuv-rewrite.ts'
import {
  installPvuvTransportGuard,
  pvuvDropCounts,
  pvuvTransportGuardActive,
  resetPvuvTransportGuardForTest,
} from './pvuv-transport.ts'

const API = 'https://in.pvuv.ai'
const FAKE = 'FAKE-TOKEN-0001'
/** 仍应上报、但路径里有像令牌的段需要改写的地址（UUID 段折叠为 :token） */
const FAKE_ID = '00000000-0000-4000-8000-00000000f001'
const origin = 'https://arcanumber.com'

/** 新建一个独立窗口（传输闸按窗口只安装一次），并记录真正发出的 fetch / beacon */
async function guardedWindow() {
  const { Window } = await import('happy-dom')
  const win = new Window({ url: `${origin}/` }) as unknown as Window & typeof globalThis
  const fetched: { url: string; body: unknown }[] = []
  const beacons: { url: string; body: unknown }[] = []
  win.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const isRequest = typeof input === 'object' && 'url' in input
    fetched.push({
      url: isRequest ? input.url : String(input),
      body: init?.body ?? (isRequest ? await input.text() : undefined),
    })
    return new win.Response(null, { status: 200 })
  }) as typeof win.fetch
  Object.defineProperty(win.navigator, 'sendBeacon', {
    configurable: true,
    writable: true,
    value: (url: string, data?: unknown) => {
      beacons.push({ url, body: data })
      return true
    },
  })
  resetPvuvTransportGuardForTest()
  installPvuvTransportGuard(
    API,
    (body) => rewritePvuvReport(body, { origin }),
    win as unknown as Parameters<typeof installPvuvTransportGuard>[2],
  )
  return { win, fetched, beacons }
}

const pageview = (u: string, r?: string) =>
  JSON.stringify({ s: 'site', e: 'pageview', u, r, vid: 'v', sid: 's', ts: 1 })

describe('installPvuvTransportGuard', () => {
  let ctx: Awaited<ReturnType<typeof guardedWindow>>
  beforeEach(async () => {
    ctx = await guardedWindow()
  })
  afterEach(() => {
    ctx.win.close?.()
  })

  it('只安装一次：再次调用不会叠加包装', async () => {
    const wrapped = ctx.win.fetch
    installPvuvTransportGuard(API, () => null, ctx.win as never)
    expect(ctx.win.fetch).toBe(wrapped)
  })

  it('默认改写函数按当前 origin 处理', async () => {
    resetPvuvTransportGuardForTest()
    const { Window } = await import('happy-dom')
    const win = new Window({ url: `${origin}/pricing` }) as unknown as Window & typeof globalThis
    const sent: unknown[] = []
    win.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(init?.body)
      return new win.Response(null)
    }) as typeof win.fetch
    installPvuvTransportGuard(API, undefined, win as never)
    await win.fetch(`${API}/in`, { method: 'POST', body: pageview(`${origin}/?token=${FAKE}`) })
    expect(JSON.parse(String(sent[0])).u).toBe(`${origin}/`)
  })

  it('fetch 到 /in 的正文被改写后才发出', async () => {
    await ctx.win.fetch(`${API}/in`, {
      method: 'POST',
      body: pageview(`${origin}/`, `${origin}/reset-password?token=${FAKE}`),
    })
    expect(ctx.fetched).toHaveLength(1)
    expect(ctx.fetched[0]?.url).toBe(`${API}/in`)
    expect(String(ctx.fetched[0]?.body)).not.toContain(FAKE)
    expect(JSON.parse(String(ctx.fetched[0]?.body)).r).toBe(`${origin}/reset-password`)
  })

  it('改写失败、非字符串正文、/in 以外的路径与带查询串的上报地址都丢弃，不发网络请求', async () => {
    const responses = await Promise.all([
      ctx.win.fetch(`${API}/in`, { method: 'POST', body: 'not json' }),
      ctx.win.fetch(`${API}/in`, { method: 'POST', body: new ctx.win.Blob([pageview(origin)]) }),
      ctx.win.fetch(`${API}/v`, { method: 'POST', body: pageview(origin) }),
      ctx.win.fetch(`${API}/in?u=${FAKE}`, { method: 'POST', body: pageview(origin) }),
      ctx.win.fetch(new ctx.win.URL(`${API}/collect`), { method: 'POST', body: pageview(origin) }),
    ])
    expect(responses.map((response) => response.status)).toEqual([204, 204, 204, 204, 204])
    expect(ctx.fetched).toEqual([])
  })

  it('Request 对象的正文同样改写后才发出', async () => {
    // f.js 与传输闸在同一 realm：用全局 Request 构造
    await ctx.win.fetch(
      new Request(`${API}/in`, {
        method: 'POST',
        body: pageview(`${origin}/blog/${FAKE_ID}`),
      }),
    )
    expect(ctx.fetched).toHaveLength(1)
    expect(ctx.fetched[0]?.url).toBe(`${API}/in`)
    expect(String(ctx.fetched[0]?.body)).not.toContain(FAKE_ID)
    expect(String(ctx.fetched[0]?.body)).toContain('/blog/:token')
  })

  it('当前地址是分享卡片（令牌在路径里）时整条不上报；作为来源出现时只留 /share-card/:token', async () => {
    const card = `${origin}/share-card/sample/${FAKE}.png`
    for (const body of [pageview(card), pageview(`${origin}/zh/Share-Card/sample/${FAKE}.png`)]) {
      const response = await ctx.win.fetch(`${API}/in`, { method: 'POST', body })
      expect(response.status).toBe(204)
    }
    expect(ctx.win.navigator.sendBeacon(`${API}/in`, pageview(card))).toBe(false)
    expect(ctx.fetched).toEqual([])
    expect(ctx.beacons).toEqual([])
    await ctx.win.fetch(`${API}/in`, { method: 'POST', body: pageview(`${origin}/`, card) })
    expect(ctx.fetched).toHaveLength(1)
    expect(String(ctx.fetched[0]?.body)).not.toContain(FAKE)
    expect(JSON.parse(String(ctx.fetched[0]?.body)).r).toBe(`${origin}/share-card/:token`)
  })

  it('其他地址的 fetch 原样放行', async () => {
    await ctx.win.fetch(`${origin}/api/health?x=1`)
    expect(ctx.fetched).toEqual([{ url: `${origin}/api/health?x=1`, body: undefined }])
  })

  it('sendBeacon 改写正文；非字符串或改写失败时不发送', () => {
    expect(ctx.win.navigator.sendBeacon(`${API}/in`, pageview(`${origin}/blog/${FAKE_ID}`))).toBe(
      true,
    )
    expect(ctx.win.navigator.sendBeacon(`${API}/in`, 'garbage')).toBe(false)
    expect(ctx.win.navigator.sendBeacon(`${API}/in`, new ctx.win.Blob([pageview(origin)]))).toBe(
      false,
    )
    expect(ctx.beacons).toHaveLength(1)
    expect(String(ctx.beacons[0]?.body)).not.toContain(FAKE_ID)
    expect(ctx.win.navigator.sendBeacon(`${origin}/api/x`, 'raw')).toBe(true)
    expect(ctx.beacons).toHaveLength(2)
  })

  it('XMLHttpRequest、WebSocket 与 EventSource 指向上报主机时直接拒绝', () => {
    const xhr = new ctx.win.XMLHttpRequest()
    expect(() => xhr.open('POST', `${API}/in`)).toThrow(
      /pvuv: request to the report host is blocked/,
    )
    expect(() => new ctx.win.WebSocket('wss://in.pvuv.ai/ws')).toThrow(
      /pvuv: request to the report host is blocked/,
    )
    if (ctx.win.EventSource)
      expect(() => new ctx.win.EventSource(`${API}/sse`)).toThrow(
        /pvuv: request to the report host is blocked/,
      )
    // 其他地址照常
    expect(() => new ctx.win.XMLHttpRequest().open('GET', `${origin}/api/health`)).not.toThrow()
  })

  it('图片信标、iframe、表单与 setAttribute 指向上报主机时不写入', () => {
    const doc = ctx.win.document
    const img = new ctx.win.Image()
    img.src = `${API}/p.gif?u=${FAKE}`
    expect(img.getAttribute('src')).toBeNull()
    const frame = doc.createElement('iframe')
    frame.src = `${API}/f?u=${FAKE}`
    expect(frame.getAttribute('src')).toBeNull()
    const form = doc.createElement('form')
    form.action = `${API}/in`
    expect(form.getAttribute('action')).toBeNull()
    const other = doc.createElement('img')
    other.setAttribute('src', `${API}/p.gif?u=${FAKE}`)
    other.setAttribute('srcset', `${origin}/a.png 1x, ${API}/p.gif?u=${FAKE} 2x`)
    expect(other.getAttribute('src')).toBeNull()
    expect(other.getAttribute('srcset')).toBeNull()
    const link = doc.createElement('link')
    link.setAttribute('href', `${API}/prefetch`)
    expect(link.getAttribute('href')).toBeNull()
    // 本站与其他第三方的正常资源不受影响
    const ok = doc.createElement('img')
    ok.src = `${origin}/images/a.png`
    ok.setAttribute('data-src', `${API}/x`)
    expect(ok.getAttribute('src')).toBe(`${origin}/images/a.png`)
    const script = doc.createElement('script')
    script.src = 'https://www.pvuv.ai/f.js'
    expect(script.getAttribute('src')).toBe('https://www.pvuv.ai/f.js')
  })

  it('站点自己的请求即使地址里含上报主机名也原样放行（按解析后的主机名判断）', async () => {
    await ctx.win.fetch(`${origin}/api/x?next=https://in.pvuv.ai/in`)
    expect(ctx.fetched.map((item) => item.url)).toEqual([
      `${origin}/api/x?next=https://in.pvuv.ai/in`,
    ])
    const img = ctx.win.document.createElement('img')
    img.src = `${origin}/a.png?from=in.pvuv.ai`
    expect(img.getAttribute('src')).toBe(`${origin}/a.png?from=in.pvuv.ai`)
    // 大小写与末尾点同样识别为上报主机
    expect((await ctx.win.fetch('https://IN.PVUV.AI./collect')).status).toBe(204)
  })

  it('sendBeacon 包在 Navigator.prototype 上，call 调用也经过改写', () => {
    const proto = (ctx.win as unknown as { Navigator: { prototype: Navigator } }).Navigator
      .prototype
    expect(pvuvTransportGuardActive(ctx.win as never)).toBe(true)
    // 原型上的原始实现不发网络请求（happy-dom），这里只确认被包住且对上报地址失败关闭
    expect(proto.sendBeacon.call(ctx.win.navigator, `${API}/in`, 'garbage')).toBe(false)
    expect(proto.sendBeacon.call(ctx.win.navigator, `${API}/collect`, pageview(origin))).toBe(false)
  })

  it('存在 fetchLater 时同样改写或丢弃', async () => {
    resetPvuvTransportGuardForTest()
    const { Window } = await import('happy-dom')
    const win = new Window({ url: `${origin}/` }) as unknown as Window & typeof globalThis
    const later: unknown[] = []
    ;(win as unknown as Record<string, unknown>).fetchLater = (url: string, init?: RequestInit) => {
      later.push([url, init?.body])
      return { activated: true }
    }
    installPvuvTransportGuard(API, (body) => rewritePvuvReport(body, { origin }), win as never)
    const fetchLater = (win as unknown as { fetchLater: (u: string, i?: RequestInit) => unknown })
      .fetchLater
    expect(fetchLater(`${API}/in`, { body: 'garbage' })).toEqual({ activated: false })
    fetchLater(`${API}/in`, { method: 'POST', body: pageview(`${origin}/?token=${FAKE}`) })
    expect(later).toHaveLength(1)
    expect(String((later[0] as unknown[])[1])).not.toContain(FAKE)
  })

  it('丢弃次数记在 __pvuvDropped', async () => {
    const before = { ...pvuvDropCounts(ctx.win as never) }
    await ctx.win.fetch(`${API}/in`, { method: 'POST', body: 'not json' })
    ctx.win.navigator.sendBeacon(`${API}/in`, new ctx.win.Blob(['x']))
    expect(pvuvDropCounts(ctx.win as never).requests).toBe(before.requests + 2)
  })

  it('安装中途失败时不记为已安装，下次调用补装；未装好时 pvuvTransportGuardActive 为 false', async () => {
    resetPvuvTransportGuardForTest()
    const { Window } = await import('happy-dom')
    const win = new Window({ url: `${origin}/` }) as unknown as Window & typeof globalThis
    const proto = (win as unknown as { Navigator: { prototype: Navigator } }).Navigator.prototype
    const original = Object.getOwnPropertyDescriptor(proto, 'sendBeacon')
    // 模拟 navigator 被冻结：sendBeacon 赋值抛错
    // happy-dom 的类在窗口之间共享，原型上可能已是包装函数：换成一个未包装的实现
    const plain = () => true
    Object.defineProperty(proto, 'sendBeacon', {
      configurable: true,
      get: () => plain,
      set: () => {
        throw new TypeError('frozen')
      },
    })
    expect(() => installPvuvTransportGuard(API, () => null, win as never)).toThrow('frozen')
    expect(pvuvTransportGuardActive(win as never)).toBe(false)
    // 恢复后再次调用：已包的 fetch 不重复包装，补装 sendBeacon
    const wrappedFetch = win.fetch
    Object.defineProperty(proto, 'sendBeacon', { configurable: true, writable: true, value: plain })
    installPvuvTransportGuard(API, () => null, win as never)
    expect(win.fetch).toBe(wrappedFetch)
    expect(pvuvTransportGuardActive(win as never)).toBe(true)
    if (original) Object.defineProperty(proto, 'sendBeacon', original)
  })

  it('元素地址里夹换行或制表符时按浏览器规则判断整串，仍然拦截', () => {
    const doc = ctx.win.document
    for (const src of [
      'https://in.pv\nuv.ai/p?d=1',
      'https://in.pv\tuv.ai/p',
      'https:\n//in.pvuv.ai/p',
      ' //in.pvuv.ai/p',
    ]) {
      const img = doc.createElement('img')
      img.src = src
      expect(img.getAttribute('src'), JSON.stringify(src)).toBeNull()
      const other = doc.createElement('img')
      other.setAttribute('src', src)
      expect(other.getAttribute('src'), JSON.stringify(src)).toBeNull()
    }
    // 多值属性逐个候选判断；普通的多值仍可写入
    const img = doc.createElement('img')
    img.setAttribute('srcset', `${origin}/a.png 1x, https://in.pvuv.ai/p 2x`)
    expect(img.getAttribute('srcset')).toBeNull()
    img.setAttribute('srcset', `${origin}/a.png 1x, ${origin}/b.png 2x`)
    expect(img.getAttribute('srcset')).toBe(`${origin}/a.png 1x, ${origin}/b.png 2x`)
  })

  it('包装标记无法伪造：带全局 Symbol 标记的普通函数不算已装好', async () => {
    resetPvuvTransportGuardForTest()
    const { Window } = await import('happy-dom')
    const win = new Window({ url: `${origin}/` }) as unknown as Window & typeof globalThis
    const sent: unknown[] = []
    const forged = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(init?.body)
      return new win.Response(null)
    }) as typeof win.fetch
    Object.defineProperty(forged, Symbol.for('pvuv.transport.wrapped'), { value: true })
    win.fetch = forged
    expect(pvuvTransportGuardActive(win as never)).toBe(false)
    installPvuvTransportGuard(API, (body) => rewritePvuvReport(body, { origin }), win as never)
    await win.fetch(`${API}/in`, { method: 'POST', body: pageview(`${origin}/?token=${FAKE}`) })
    expect(String(sent[0])).not.toContain(FAKE)
  })

  it('别的库在装闸之后又包一层 fetch：重新安装再包一层，同一请求只改写、计数一次', async () => {
    const rewrites: string[] = []
    resetPvuvTransportGuardForTest()
    const { Window } = await import('happy-dom')
    const win = new Window({ url: `${origin}/` }) as unknown as Window & typeof globalThis
    const sent: unknown[] = []
    win.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(init?.body)
      return new win.Response(null)
    }) as typeof win.fetch
    const rewrite = (body: string) => {
      rewrites.push(body)
      return rewritePvuvReport(body, { origin })
    }
    installPvuvTransportGuard(API, rewrite, win as never)
    const ours = win.fetch
    win.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      ours(input, init)) as typeof win.fetch
    expect(pvuvTransportGuardActive(win as never)).toBe(false)
    installPvuvTransportGuard(API, rewrite, win as never)
    expect(pvuvTransportGuardActive(win as never)).toBe(true)
    await win.fetch(`${API}/in`, { method: 'POST', body: pageview(`${origin}/?token=${FAKE}`) })
    expect(rewrites).toHaveLength(1)
    expect(sent).toHaveLength(1)
    expect(String(sent[0])).not.toContain(FAKE)
    const before = pvuvDropCounts(win as never).requests
    await win.fetch(`${API}/in`, { method: 'POST', body: 'garbage' })
    expect(pvuvDropCounts(win as never).requests).toBe(before + 1)
  })
})

// 模板原有用例（PR #558 第 1 轮），按统一实现调整：只放行 <api>/in，转发到规范的上报地址
describe('installPvuvTransportGuard（模板用例：注入的目标对象）', () => {
  const BODY = JSON.stringify({
    s: 'site',
    e: 'pageview',
    u: 'https://a.example/pricing?token=PVUV-TOKEN',
    r: 'https://a.example/s/sample/PVUV-TOKEN',
  })

  function fakeTarget() {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'),
    )
    const sendBeacon = vi.fn((_url: string | URL, _data?: BodyInit | null) => true)
    const open = vi.fn()
    const target = {
      fetch,
      navigator: { sendBeacon },
      XMLHttpRequest: { prototype: { open } },
      location: { href: 'https://a.example/pricing' },
    }
    return {
      target: target as unknown as Parameters<typeof installPvuvTransportGuard>[2] & typeof target,
      fetch,
      sendBeacon,
      open,
    }
  }
  const rewrite = (body: string) => rewritePvuvReport(body, { origin: 'https://a.example' })

  afterEach(() => resetPvuvTransportGuardForTest())

  it('改写后的正文才会发出，令牌与路径令牌都不在其中；其他地址原样放行', async () => {
    resetPvuvTransportGuardForTest()
    const { target, fetch, sendBeacon } = fakeTarget()
    installPvuvTransportGuard(API, rewrite, target)
    await target.fetch(`${API}/in`, { method: 'POST', body: BODY })
    const sent = String(fetch.mock.calls[0]?.[1]?.body)
    expect(JSON.parse(sent)).toMatchObject({
      u: 'https://a.example/pricing',
      r: 'https://a.example/s/:token',
    })
    expect(sent).not.toContain('PVUV-TOKEN')
    await target.fetch(new Request(`${API}/in`, { method: 'POST', body: BODY }))
    expect(fetch.mock.calls[1]?.[0]).toBe(`${API}/in`)
    expect(String(fetch.mock.calls[1]?.[1]?.body)).not.toContain('PVUV-TOKEN')
    target.navigator.sendBeacon(`${API}/in`, BODY)
    expect(String(sendBeacon.mock.calls[0]?.[1])).not.toContain('PVUV-TOKEN')

    await target.fetch('/api/health')
    await target.fetch('https://other.example/in', { body: BODY })
    expect(fetch.mock.calls.slice(2).map(([input]) => String(input))).toEqual([
      '/api/health',
      'https://other.example/in',
    ])
    expect(fetch.mock.calls[3]?.[1]?.body).toBe(BODY)
  })

  it('失败关闭：正文不是字符串、改写函数抛错或返回 null、/in 以外的路径时丢弃整个请求', async () => {
    resetPvuvTransportGuardForTest()
    const { target, fetch, sendBeacon } = fakeTarget()
    let mode: 'throw' | 'null' = 'throw'
    installPvuvTransportGuard(
      API,
      () => {
        if (mode === 'throw') throw new Error('bad shape')
        return null
      },
      target,
    )
    expect((await target.fetch(`${API}/in`, { body: BODY })).status).toBe(204)
    expect(target.navigator.sendBeacon(`${API}/in`, new Blob([BODY]))).toBe(false)
    mode = 'null'
    expect(
      (await target.fetch(`${API}/in`, { body: new URLSearchParams({ u: 'x' }) })).status,
    ).toBe(204)
    expect(target.navigator.sendBeacon(`${API}/in`, BODY)).toBe(false)
    expect((await target.fetch(`${API}/v`, { body: BODY })).status).toBe(204)
    expect(fetch).not.toHaveBeenCalled()
    expect(sendBeacon).not.toHaveBeenCalled()
  })

  it('拒绝发往上报地址的 XMLHttpRequest，其他地址照常', () => {
    resetPvuvTransportGuardForTest()
    const { target, open } = fakeTarget()
    installPvuvTransportGuard(API, (body) => body, target)
    const xhr = target.XMLHttpRequest.prototype as unknown as XMLHttpRequest
    expect(() => xhr.open('POST', `${API}/in`)).toThrow(/blocked/)
    xhr.open('GET', '/api/health')
    expect(open).toHaveBeenCalledTimes(1)
  })
})
