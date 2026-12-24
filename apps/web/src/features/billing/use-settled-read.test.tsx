// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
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

it('定时补读与回到前台重叠：同一时刻只有一条在途，结束后回到前台仍可再补', async () => {
  const { replies, load, apply, refresh } = setup()
  await refresh()
  await settle(() => replies[0]?.reject(new Error('offline')))
  // 回到前台先发出，定时到点时它仍在途
  await foreground()
  expect(load).toHaveBeenCalledTimes(2)
  await wait(SETTLED_READ_RETRY_MS)
  await foreground()
  expect(load).toHaveBeenCalledTimes(2)
  await settle(() => replies[1]?.reject(new Error('offline')))
  await foreground()
  expect(load).toHaveBeenCalledTimes(3)
  await settle(() => replies[2]?.resolve(98))
  expect(apply.mock.calls).toEqual([[98]])
  await foreground()
  expect(load).toHaveBeenCalledTimes(3)
})
