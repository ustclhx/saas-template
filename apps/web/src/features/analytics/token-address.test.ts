import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const sent: string[] = []
let page: EventTarget & { location: URL; history: Pick<History, 'pushState' | 'replaceState'> }

beforeEach(() => {
  vi.resetModules()
  sent.length = 0
  const move = (_state: unknown, _title: string, url?: string | URL | null) => {
    page.location = new URL(url ?? '', page.location)
  }
  page = Object.assign(new EventTarget(), {
    location: new URL('https://acme.example/pricing'),
    history: { pushState: move, replaceState: move },
  })
  vi.stubGlobal('window', page)
  vi.stubGlobal(
    'Navigator',
    class {
      sendBeacon(url: string) {
        sent.push(url)
        return true
      }
    },
  )
  vi.stubGlobal(
    'XMLHttpRequest',
    class {
      url = ''
      open(_method: string, url: string) {
        this.url = url
      }
      send() {
        sent.push(this.url)
      }
    },
  )
})
afterEach(() => vi.unstubAllGlobals())

const COLLECT = 'https://e.clarity.ms/collect'
const upload = (url: string) => {
  const request = new XMLHttpRequest()
  request.open('POST', url)
  request.send()
  return new Navigator().sendBeacon(url)
}

it('短暂到过带令牌的地址也记住：后退、站内跳转、只变查询参数', async () => {
  for (const visit of [
    () => {
      page.location = new URL('/s/sample/T', page.location)
      page.dispatchEvent(new Event('popstate'))
    },
    () => page.history.pushState(null, '', '/zh/s/sample/T'),
    () => page.history.replaceState(null, '', '/pricing?token=T'),
  ]) {
    vi.resetModules()
    Reflect.deleteProperty(page, '__sawTokenAddress')
    page.location = new URL('https://acme.example/pricing')
    const { sawTokenAddress, watchTokenAddress } = await import('./token-address.ts')
    watchTokenAddress()
    expect(sawTokenAddress()).toBe(false)
    visit()
    page.location = new URL('https://acme.example/pricing')
    expect(sawTokenAddress()).toBe(true)
  }
})

it('Clarity 出站闸：到过带令牌的地址后丢弃它的上报，离开也不恢复；其他请求不受影响', async () => {
  const { installClarityGate } = await import('./clarity-gate.ts')
  installClarityGate()
  upload(COLLECT)
  expect(sent).toEqual([COLLECT, COLLECT])
  sent.length = 0
  page.history.pushState(null, '', '/s/sample/T')
  // 返回 true：Clarity 不会改用 XHR 重试
  expect(upload(COLLECT)).toBe(true)
  page.history.pushState(null, '', '/pricing')
  upload(COLLECT)
  expect(sent).toEqual([])
  upload('/api/upload')
  upload('https://notclarity.ms/collect')
  expect(sent).toHaveLength(4)
})

/** 与 clarity-js 0.8.78 的 clarity.ts、queue.ts 相同的启动、停止与重启（2026-12-24 核对） */
function sdk() {
  type Global = ((...args: unknown[]) => void) & { q?: unknown[][]; v?: string }
  const w = page as unknown as { clarity?: Global }
  const state = { active: false }
  let ran = false
  const methods: Record<string, (config?: unknown) => void> = {
    start(config) {
      if (state.active) return
      state.active = true
      ran = true
      if (!config) process()
    },
    stop() {
      if (!state.active) return
      state.active = false
      const queued: Global = (...args) => {
        if (!w.clarity) return
        w.clarity.q = w.clarity.q ?? []
        w.clarity.q.push(args)
      }
      w.clarity = queued
    },
  }
  const process = () => {
    if (w.clarity?.v) return
    const queue = w.clarity?.q ?? []
    w.clarity = (method, ...args) => methods[method as string]?.(...args)
    w.clarity.v = '0.8.78'
    while (queue.length > 0) w.clarity(...(queue.shift() ?? []))
  }
  /** 官方标签脚本：装好排队函数，把启动参数放在队首 */
  const tag = () => {
    if (!w.clarity) {
      const queued: Global = (...args) => {
        queued.q = queued.q ?? []
        queued.q.push(args)
      }
      w.clarity = queued
    }
    w.clarity('start', { projectId: 'x' })
    w.clarity.q?.unshift(w.clarity.q.pop() ?? [])
  }
  // 换地址后的定时器、闲置后的监听都在启动后才有，没启动过就没有重启
  const restart = () => {
    if (ran) methods.start?.()
  }
  return { state, tag, process, restart }
}

const visit = () => page.history.pushState(null, '', '/s/sample/T')
const stopCases: [string, (clarity: ReturnType<typeof sdk>) => void][] = [
  [
    'SDK 正在运行',
    ({ tag, process, state }) => {
      tag()
      process()
      expect(state.active).toBe(true)
      visit()
      expect(state.active).toBe(false)
    },
  ],
  [
    '已安排的重启',
    ({ tag, process, restart }) => {
      tag()
      process()
      ;(page as unknown as { clarity: (method: string) => void }).clarity('stop')
      visit()
      restart()
    },
  ],
  [
    'SDK 晚到',
    ({ tag, process }) => {
      tag()
      visit()
      process()
    },
  ],
  [
    '标签脚本也晚到',
    ({ tag, process }) => {
      visit()
      tag()
      process()
    },
  ],
]

it.each(stopCases)('到过带令牌的地址就停掉 Clarity，离开也不恢复：%s', async (_name, run) => {
  const { installClarityGate } = await import('./clarity-gate.ts')
  installClarityGate()
  const clarity = sdk()
  run(clarity)
  page.history.pushState(null, '', '/pricing')
  // 之后它自己再重启几次，也都随即停掉
  for (let round = 0; round < 3; round += 1) {
    await Promise.resolve()
    expect(clarity.state.active).toBe(false)
    clarity.restart()
  }
  await Promise.resolve()
  expect(clarity.state.active).toBe(false)
})
