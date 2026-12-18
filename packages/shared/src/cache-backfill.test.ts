import { describe, expect, it, vi } from 'vitest'
import { backfillCache } from './cache-backfill.ts'

describe('backfillCache', () => {
  it('写失败（含同步抛出）只交给 onError，不向调用方抛出', async () => {
    const onError = vi.fn()
    await backfillCache(async () => Promise.reject(new Error('429')), { onError })
    await backfillCache(
      () => {
        throw new Error('sync')
      },
      { onError },
    )
    expect(onError).toHaveBeenCalledTimes(2)
  })

  it('有后台任务能力时不等写完，写入交给 waitUntil', async () => {
    const tasks: Promise<unknown>[] = []
    let finish = () => {}
    const write = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    await backfillCache(write, {
      background: { waitUntil: (task) => tasks.push(task) },
      onError: vi.fn(),
    })
    expect(tasks).toHaveLength(1)
    finish()
    await tasks[0]
    expect(write).toHaveBeenCalledOnce()
  })

  it('onError 重新抛出时传给调用方（如 PayPal 调用方中止）', async () => {
    const aborted = new Error('aborted')
    await expect(
      backfillCache(async () => Promise.reject(aborted), {
        onError: (error) => {
          throw error
        },
      }),
    ).rejects.toBe(aborted)
  })
})
