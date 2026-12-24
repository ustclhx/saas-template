// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SETTLED_READ_RETRY_MS, useSettledRead } from './use-settled-read.ts'

const settle = (run: () => void) =>
  act(async () => {
    run()
    await vi.advanceTimersByTimeAsync(0)
  })
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
const foreground = () => settle(() => document.dispatchEvent(new Event('visibilitychange')))

function setup() {
  const replies: { resolve: (value: number) => void; reject: (error: Error) => void }[] = []
  const load = vi.fn(
    () => new Promise<number>((resolve, reject) => void replies.push({ resolve, reject })),
  )
  const apply = vi.fn()
  const { result } = renderHook(() => useSettledRead(load, apply))
  return { replies, load, apply, refresh: () => settle(() => result.current()) }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('较新的读取已经成功，较早的一次随后失败：不再补读', async () => {
  const { replies, load, apply, refresh } = setup()
  await refresh()
  await refresh()
  await settle(() => replies[1]?.resolve(98))
  await settle(() => replies[0]?.reject(new Error('offline')))
  await wait(SETTLED_READ_RETRY_MS * 2)
  await foreground()
  expect(load).toHaveBeenCalledTimes(2)
  expect(apply.mock.calls).toEqual([[98]])
})

it('定时补读先取到旧数据还没返回，结算提交后切回前台：一次就更新，旧响应最后到达也不覆盖', async () => {
  const held = { settled: false, balance: 84 }
  let server = held
  const replies: (() => void)[] = []
  // 读到什么由发出时决定，何时到达由用例决定
  const load = vi.fn(() => {
    const seen = server
    return new Promise<typeof held>((resolve) => void replies.push(() => resolve(seen)))
  })
  const { result } = renderHook(() => {
    const [shown, setShown] = useState(held)
    useSettledRead(load, setShown, !shown.settled)
    return shown
  })
  await wait(SETTLED_READ_RETRY_MS)
  expect(load).toHaveBeenCalledTimes(1)
  server = { settled: true, balance: 98 }
  await foreground()
  await settle(() => replies[1]?.())
  await settle(() => replies[0]?.())
  expect(result.current).toEqual({ settled: true, balance: 98 })
  // 拿到结算结果后停止
  await wait(SETTLED_READ_RETRY_MS * 2)
  await foreground()
  expect(load).toHaveBeenCalledTimes(2)
})
