import { useCallback, useEffect, useRef, useState } from 'react'

/** 读取失败或仍未结算时，退避多久重试一次 */
export const SETTLED_READ_RETRY_MS = 2_000

/**
 * 结算后重新读取余额一类的数据，返回触发读取的函数（引用不变）：
 * - 只接受最新的有效结果，较早发起的读取晚到也不覆盖；
 * - 读取失败，或 `unsettled`（页面知道已经结束，读到的却还没结算）时退避重试一次；仍没拿到的，页面回到前台时补读一次。
 *   拿到结算结果或离开页面即停止，不做持续轮询；定时与回到前台触发的补读同一时刻最多一条。
 * `load` 返回 null 按失败处理。
 */
export function useSettledRead<T>(
  load: () => Promise<T | null>,
  apply: (value: T) => void,
  unsettled = false,
): () => void {
  const handlers = useRef({ load, apply })
  handlers.current = { load, apply }
  const reads = useRef({ started: 0, applied: 0, catchingUp: false })
  /** 尚未补上的失败次数；补读自身失败不累加，避免反复重试 */
  const [missed, setMissed] = useState(0)

  const read = useCallback(async (catchUp: boolean) => {
    if (catchUp && reads.current.catchingUp) return
    if (catchUp) reads.current.catchingUp = true
    const current = ++reads.current.started
    const value = await handlers.current.load().catch(() => null)
    if (catchUp) reads.current.catchingUp = false
    if (value === null) {
      // 更新的一次读取已经成功时，较早的失败不用再补
      if (!catchUp && current > reads.current.applied) setMissed((count) => count + 1)
      return
    }
    if (current < reads.current.applied) return
    reads.current.applied = current
    handlers.current.apply(value)
    // 更新的一次读取仍在途时，由它决定是否还需要补读
    if (current === reads.current.started) setMissed(0)
  }, [])

  useEffect(() => {
    if (!unsettled && missed === 0) return
    const timer = setTimeout(() => void read(true), SETTLED_READ_RETRY_MS)
    const onVisible = () => {
      if (!document.hidden) void read(true)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [unsettled, missed, read])

  return useCallback(() => void read(false), [read])
}
