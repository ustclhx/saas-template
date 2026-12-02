import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installPvuvTransportGuard,
  type PvuvTransportTarget,
  resetPvuvTransportGuardForTest,
  rewritePvuvReport,
} from './pvuv-transport.ts'

const API = 'https://in.pvuv.ai'
const BODY = JSON.stringify({
  e: 'pageview',
  u: 'https://a.example/reset-password?token=PVUV-TOKEN',
  r: 'https://a.example/s/sample/PVUV-TOKEN',
})

function fakeTarget() {
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'))
  const sendBeacon = vi.fn((_url: string | URL, _data?: BodyInit | null) => true)
  const open = vi.fn()
  const target = {
    fetch,
    navigator: { sendBeacon },
    XMLHttpRequest: { prototype: { open } },
    location: { href: 'https://a.example/pricing' },
  }
  return { target: target as unknown as PvuvTransportTarget, fetch, sendBeacon, open }
}

afterEach(() => resetPvuvTransportGuardForTest())

describe('pvuv 上报改写闸', () => {
  it('改写函数接入前的占位：发往上报地址的 fetch 与 sendBeacon 一律丢弃', async () => {
    expect(rewritePvuvReport(BODY)).toBeNull()
    const { target, fetch, sendBeacon } = fakeTarget()
    installPvuvTransportGuard(API, undefined, target)
    const response = await target.fetch(`${API}/in`, { method: 'POST', body: BODY })
    expect(response.status).toBe(204)
    expect(target.navigator.sendBeacon(`${API}/in`, BODY)).toBe(false)
    expect(
      await target.fetch(new Request(`${API}/v`, { method: 'POST', body: BODY })),
    ).toHaveProperty('status', 204)
    expect(fetch).not.toHaveBeenCalled()
    expect(sendBeacon).not.toHaveBeenCalled()
  })

  it('改写后的正文才会发出；其他地址原样放行', async () => {
    const { target, fetch, sendBeacon } = fakeTarget()
    const rewrite = vi.fn((body: string) => body.replaceAll('?token=PVUV-TOKEN', ''))
    installPvuvTransportGuard(API, rewrite, target)
    await target.fetch(`${API}/in`, { method: 'POST', body: BODY })
    expect(fetch.mock.calls[0]?.[1]?.body).not.toContain('PVUV-TOKEN?')
    expect(fetch.mock.calls[0]?.[1]?.body).not.toContain('?token=')
    await target.fetch(new Request(`${API}/in`, { method: 'POST', body: BODY }))
    const request = fetch.mock.calls[1]?.[0] as Request
    expect(await request.text()).not.toContain('?token=')
    target.navigator.sendBeacon(`${API}/in`, BODY)
    expect(sendBeacon.mock.calls[0]?.[1]).not.toContain('?token=')

    await target.fetch('/api/health')
    await target.fetch('https://other.example/in', { body: BODY })
    expect(fetch.mock.calls.slice(2).map(([input]) => String(input))).toEqual([
      '/api/health',
      'https://other.example/in',
    ])
    expect(fetch.mock.calls[3]?.[1]?.body).toBe(BODY)
  })

  it('失败关闭：正文不是字符串、改写函数抛错或返回 null 时丢弃整个请求', async () => {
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
    expect(fetch).not.toHaveBeenCalled()
    expect(sendBeacon).not.toHaveBeenCalled()
  })

  it('拒绝发往上报地址的 XMLHttpRequest，其他地址照常', () => {
    const { target, open } = fakeTarget()
    installPvuvTransportGuard(API, (body) => body, target)
    const xhr = target.XMLHttpRequest?.prototype as XMLHttpRequest
    expect(() => xhr.open('POST', `${API}/in`)).toThrow(/blocked/)
    xhr.open('GET', '/api/health')
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('只安装一次', () => {
    const { target } = fakeTarget()
    installPvuvTransportGuard(API, undefined, target)
    const wrapped = target.fetch
    installPvuvTransportGuard(API, undefined, target)
    expect(target.fetch).toBe(wrapped)
  })
})
