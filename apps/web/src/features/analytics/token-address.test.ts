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
