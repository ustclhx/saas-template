import { useEffect, useState } from 'react'
import { PRICING_POLL_MS } from './pricing-data.ts'

/** 冷缓存只能给构建快照时，水合后按这些间隔重新读取，直到拿到缓存目录；用尽后显示快照内容。 */
export const SNAPSHOT_RETRY_MS = [1000, 2000, 4000, 8000] as const

/**
 * 定价页的目录：已打开的页面按小时重新读取。服务端只能给构建快照（`snapshot: true`）时 `settled` 为 false，
 * 页面先显示加载态，不把未确认的金额和可买状态给访客看；拿到缓存目录或重试用尽后为 true。
 */
export function useLivePricing<T extends { readonly snapshot?: true }>(
  initial: T,
  read: () => Promise<T>,
) {
  const [catalog, setCatalog] = useState(initial)
  const [settled, setSettled] = useState(!initial.snapshot)
  useEffect(() => {
    setCatalog(initial)
    setSettled(!initial.snapshot)
    let active = true
    let retry: ReturnType<typeof setTimeout> | undefined
    const retryUntilCached = (attempt: number) => {
      const delay = SNAPSHOT_RETRY_MS[attempt]
      if (delay === undefined) {
        setSettled(true)
        return
      }
      retry = setTimeout(async () => {
        try {
          const refreshed = await read()
          if (!active) return
          if (!refreshed.snapshot) {
            setCatalog(refreshed)
            setSettled(true)
            return
          }
        } catch {
          // 网络不可达时继续按间隔重试
        }
        if (active) retryUntilCached(attempt + 1)
      }, delay)
    }
    if (initial.snapshot) retryUntilCached(0)
    const timer = setInterval(async () => {
      try {
        const refreshed = await read()
        if (active) setCatalog(refreshed)
      } catch {
        // 网络不可达时保留当前展示；结账入口始终重新读取服务端价格。
      }
    }, PRICING_POLL_MS)
    return () => {
      active = false
      clearTimeout(retry)
      clearInterval(timer)
    }
  }, [initial, read])
  return { catalog, settled }
}
