import { useEffect, useState } from 'react'
import { PRICING_POLL_MS } from './pricing-data.ts'

/**
 * 冷缓存只能给构建快照时，水合后按这些基准间隔重读，直到拿到正式目录。每次在基准上随机错峰（0.5–1.5 倍），
 * 同时打开的大量页面不会同一时刻打到服务端。
 */
export const SNAPSHOT_RETRY_MS = [1000, 2000, 4000, 8000] as const

/**
 * - `ready`：正式目录（共享缓存或数据库），可以展示金额与可买状态；
 * - `loading`：服务端只给了构建快照，正在重读；
 * - `unavailable`：重读用尽仍没有正式目录。页面保持中性（不展示快照里的示例金额），由访客手动重试。
 */
export type LivePricingStatus = 'ready' | 'loading' | 'unavailable'

/**
 * 定价页的目录。服务端只能给构建快照（`snapshot: true`）时先不展示金额，水合后按 SNAPSHOT_RETRY_MS 快重读：
 * 快重读 `read(true)` 只查共享缓存、不调度读库（另一实例写好的目录随时可见，重读再多也不唤醒数据库），
 * 只在前台标签执行，隐藏时暂停、回到前台继续。已打开的页面按小时 `read(false)` 正常读取；
 * 拿到正式目录后，任何返回快照的读取都不会把它换回快照。
 */
export function useLivePricing<T extends { readonly snapshot?: true }>(
  initial: T,
  read: (cachedOnly: boolean) => Promise<T>,
) {
  const [catalog, setCatalog] = useState(initial)
  const [status, setStatus] = useState<LivePricingStatus>(initial.snapshot ? 'loading' : 'ready')
  useEffect(() => {
    setCatalog(initial)
    setStatus(initial.snapshot ? 'loading' : 'ready')
    let active = true
    let trusted = !initial.snapshot
    let attempt = 0
    let retry: ReturnType<typeof setTimeout> | undefined
    const accept = (refreshed: T) => {
      if (!active || refreshed.snapshot) return false
      trusted = true
      setCatalog(refreshed)
      setStatus('ready')
      return true
    }
    const scheduleQuickRead = () => {
      clearTimeout(retry)
      retry = undefined
      if (trusted || document.hidden) return
      const base = SNAPSHOT_RETRY_MS[attempt]
      if (base === undefined) {
        setStatus('unavailable')
        return
      }
      retry = setTimeout(
        async () => {
          retry = undefined
          attempt += 1
          try {
            if (accept(await read(true))) return
          } catch {
            // 网络不可达时继续按间隔重试
          }
          if (active) scheduleQuickRead()
        },
        base * (0.5 + Math.random()),
      )
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        clearTimeout(retry)
        retry = undefined
      } else if (retry === undefined) scheduleQuickRead()
    }
    if (initial.snapshot) {
      document.addEventListener('visibilitychange', onVisibilityChange)
      scheduleQuickRead()
    }
    const timer = setInterval(async () => {
      try {
        accept(await read(false))
      } catch {
        // 网络不可达时保留当前展示；结账入口始终重新读取服务端价格。
      }
    }, PRICING_POLL_MS)
    return () => {
      active = false
      clearTimeout(retry)
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [initial, read])
  return { catalog, status }
}
