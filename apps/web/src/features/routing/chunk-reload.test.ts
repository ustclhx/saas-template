import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  afterPaintLoader,
  RELOAD_KEY as LOADER_RELOAD_KEY,
  RELOAD_WINDOW_MS as LOADER_RELOAD_WINDOW_MS,
} from '../../../scripts/marketing-html.mjs'
import {
  holdReload,
  holdReloadDuring,
  installChunkReload,
  isChunkLoadError,
  RELOAD_KEY,
  RELOAD_WINDOW_MS,
  reloadForChunkError,
} from './chunk-reload.ts'

const missing = (chunk: string) =>
  new TypeError(`Failed to fetch dynamically imported module: https://app.test/assets/${chunk}.js`)

/** 会话存储替身：fail 为 'get' / 'set' 时对应操作抛错（隐私模式、存储被禁用） */
function storage(fail?: 'get' | 'set') {
  const store = new Map<string, string>()
  return {
    store,
    api: {
      getItem: (key: string) => {
        if (fail === 'get') throw new Error('denied')
        return store.get(key) ?? null
      },
      setItem: (key: string, value: string) => {
        if (fail === 'set') throw new Error('quota')
        store.set(key, value)
      },
    } as unknown as Storage,
  }
}

function page(options: { fail?: 'get' | 'set'; onLine?: boolean; pathname?: string } = {}) {
  const events = new EventTarget()
  const { store, api } = storage(options.fail)
  const location = { reload: vi.fn(), pathname: options.pathname ?? '/pricing' }
  const target = {
    addEventListener: events.addEventListener.bind(events),
    sessionStorage: api,
    location,
    navigator: { onLine: options.onLine ?? true },
  }
  installChunkReload(target as never)
  return {
    target,
    store,
    location,
    /** Vite 预加载包装派发的事件：原错误放在 payload */
    preloadError(error: unknown) {
      const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), {
        payload: error,
      })
      events.dispatchEvent(event)
      return event.defaultPrevented
    },
    /** 用户在表单字段里输入 */
    typeInForm() {
      const field = { closest: (selector: string) => (selector === 'form' ? {} : null) }
      const event = new Event('input')
      Object.defineProperty(event, 'target', { value: field })
      events.dispatchEvent(event)
    },
    /** 照搬 TanStack Router 1.170 lazyRouteComponent 的自刷判断：没有它的记录且仍识别为缺块才刷新 */
    routerWouldReload(error: Error) {
      if (!isChunkLoadError(error)) return false
      try {
        return !api.getItem(`tanstack_router_reload:${error.message}`)
      } catch {
        return true
      }
    },
  }
}

afterEach(() => vi.restoreAllMocks())

describe('脚本分块取不到时全站只刷新一次', () => {
  it('两个不同分块先后缺失：只刷一次，之后交回原错误，路由也不会再自刷', () => {
    const tab = page()
    const pricing = missing('pricing-1')
    expect(tab.preloadError(pricing)).toBe(true)
    expect(tab.location.reload).toHaveBeenCalledOnce()
    // 刷新后的页面里，同一个分块和另一个分块仍缺失
    for (const error of [missing('pricing-1'), missing('start-1')]) {
      expect(tab.preloadError(error)).toBe(false)
      expect(tab.routerWouldReload(error)).toBe(false)
    }
    expect(tab.location.reload).toHaveBeenCalledOnce()
  })

  it('隔了一个时间窗（下一次发布）可以再刷一次；首帧加载器与这里共用同一份额度', () => {
    const tab = page()
    const start = 1_000_000
    expect(reloadForChunkError(tab.target as never, missing('a'), start)).toBe(true)
    expect(
      reloadForChunkError(tab.target as never, missing('b'), start + RELOAD_WINDOW_MS - 1),
    ).toBe(false)
    expect(reloadForChunkError(tab.target as never, missing('c'), start + RELOAD_WINDOW_MS)).toBe(
      true,
    )
    expect(LOADER_RELOAD_KEY).toBe(RELOAD_KEY)
    expect(LOADER_RELOAD_WINDOW_MS).toBe(RELOAD_WINDOW_MS)
  })

  it('模块执行时抛的普通错误不刷新，也不占额度', () => {
    const tab = page()
    expect(tab.preloadError(new Error('boom in module body'))).toBe(false)
    expect(tab.location.reload).not.toHaveBeenCalled()
    expect(tab.store.has(RELOAD_KEY)).toBe(false)
  })

  it('浏览器报告离线时保留当前页面，不占额度，路由也不自刷', () => {
    const tab = page({ onLine: false })
    const error = missing('pricing-1')
    expect(tab.preloadError(error)).toBe(false)
    expect(tab.location.reload).not.toHaveBeenCalled()
    expect(tab.store.has(RELOAD_KEY)).toBe(false)
    expect(tab.routerWouldReload(error)).toBe(false)
  })

  it('当前页面填了表单：不刷新（注册时填好的姓名不会被清空）；换到别的页面后恢复', () => {
    const tab = page({ pathname: '/register' })
    tab.typeInForm()
    const error = missing('register-1')
    expect(tab.preloadError(error)).toBe(false)
    expect(tab.location.reload).not.toHaveBeenCalled()
    expect(tab.routerWouldReload(error)).toBe(false)
    tab.location.pathname = '/pricing'
    expect(tab.preloadError(missing('pricing-1'))).toBe(true)
  })

  it('结账、退款等写操作进行中：不刷新，写请求不会被刷新打断后重发；结束后恢复', () => {
    const tab = page()
    const checkout = vi.fn()
    const release = holdReload()
    checkout()
    expect(tab.preloadError(missing('billing-1'))).toBe(false)
    expect(tab.location.reload).not.toHaveBeenCalled()
    release()
    release()
    expect(checkout).toHaveBeenCalledOnce()
    expect(tab.preloadError(missing('billing-2'))).toBe(true)
  })

  it('写请求挂起时离开页面：再遇分块 404 不刷新；请求结束（成功或失败）才恢复', async () => {
    const tab = page({ pathname: '/app/w/billing-return' })
    let finish!: (value: string) => void
    let fail!: (error: Error) => void
    const confirm = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)))
    const pending = holdReloadDuring(confirm)
    // 用户点「返回账单」：组件卸载、换了页面，但请求还挂着
    tab.location.pathname = '/app/w/billing'
    expect(tab.preloadError(missing('billing-1'))).toBe(false)
    expect(tab.location.reload).not.toHaveBeenCalled()
    finish('ok')
    await expect(pending).resolves.toBe('ok')
    expect(confirm).toHaveBeenCalledOnce()
    // 失败的请求同样在结束时解除
    const refund = holdReloadDuring(() => new Promise((_, reject) => (fail = reject)))
    expect(tab.preloadError(missing('billing-2'))).toBe(false)
    fail(new Error('network'))
    await expect(refund).rejects.toThrow('network')
    expect(tab.preloadError(missing('billing-3'))).toBe(true)
    expect(tab.location.reload).toHaveBeenCalledOnce()
  })

  it('结账、订阅管理、退款申请、后台退款审核、付款回跳确认的写请求都经 holdReloadDuring', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
    for (const [file, calls] of [
      ['../../routes/app/$slug/billing.tsx', ['checkoutCustomer(', 'manageCustomerSubscription(']],
      ['../billing/refund-section.tsx', ['requestCustomerRefund(']],
      ['../../routes/app/$slug/billing-return.tsx', ['confirmCustomerCheckout(']],
      ['../../routes/admin/billing/refunds.tsx', ['holdReloadDuring(action)']],
    ] as const) {
      const source = read(file)
      for (const call of calls) {
        const at = source.indexOf(call)
        expect(at, `${file} 缺少 ${call}`).toBeGreaterThan(-1)
        expect(
          source.slice(Math.max(0, at - 80), at + call.length),
          `${file} 的 ${call} 没有包在 holdReloadDuring 里：写请求挂起期间要阻止自动刷新（features/routing/chunk-reload.ts）`,
        ).toContain('holdReloadDuring(')
      }
    }
  })

  it.each(['get', 'set'] as const)(
    '会话存储%s失败：不刷新、不另抛存储异常，原错误交回原有处理且路由不再识别成缺块',
    (fail) => {
      const tab = page({ fail })
      const error = missing('pricing-1')
      expect(() => tab.preloadError(error)).not.toThrow()
      expect(tab.location.reload).not.toHaveBeenCalled()
      expect(tab.routerWouldReload(error)).toBe(false)
      expect(error.message).toContain('pricing-1')
    },
  )
})

describe('首帧后加载器：入口脚本取不到时按同一份额度刷新', () => {
  function runLoader(options: { onLine?: boolean } = {}) {
    const scripts: { onerror?: () => void }[] = []
    const { store, api } = storage()
    const reload = vi.fn()
    const document = {
      readyState: 'complete',
      head: { appendChild: (node: { onerror?: () => void }) => scripts.push(node) },
      createElement: () => ({}),
    }
    const source = afterPaintLoader({ scripts: ['/assets/index-1.js'] }).replace(
      /^<script>|<\/script>$/g,
      '',
    )
    runInNewContext(source, {
      document,
      navigator: { onLine: options.onLine ?? true },
      sessionStorage: api,
      location: { reload },
      setTimeout: (fn: () => void) => fn(),
      addEventListener: () => {},
      window: {},
      Date,
    })
    return { scripts, store, reload }
  }

  it('入口脚本 404：刷新一次；刷新后仍 404 不再刷', () => {
    const first = runLoader()
    first.scripts[0]?.onerror?.()
    expect(first.reload).toHaveBeenCalledOnce()
    expect(first.store.has(RELOAD_KEY)).toBe(true)
    first.scripts[0]?.onerror?.()
    expect(first.reload).toHaveBeenCalledOnce()
  })

  it('离线时不刷新', () => {
    const offline = runLoader({ onLine: false })
    offline.scripts[0]?.onerror?.()
    expect(offline.reload).not.toHaveBeenCalled()
  })
})
