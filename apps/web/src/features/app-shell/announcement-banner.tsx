import { useEffect, useRef, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { getAnnouncement } from '../admin/settings-announcement.functions.ts'
import { ANNOUNCEMENT_SAVED_EVENT } from './announcement-events.ts'

export const ANNOUNCEMENT_POLL_INTERVAL_MS = 60_000

/**
 * 站点公告横幅，挂在根布局，所有页面都会渲染。标签页隐藏时暂停轮询、回到前台立即读取一次：
 * 轮询间隔与设置 KV 缓存 TTL 同为 60 秒，几乎每次都会穿透到数据库，遗忘在后台的标签页
 * 会让 Neon 永远无法缩容到零（见 production-neon §4 成本基线）。
 * 后台页面（poll=false）不定时读取，后台概况静置时不发请求（admin-charts-console 空数据与出错一节）；
 * 只在进出后台、回到前台和后台保存公告成功时更新，并保留最新结果。
 */
export function AnnouncementBanner({
  initial,
  poll = true,
}: {
  /** null：服务端在冷库截止时间内没读到（settings-announcement.functions.ts），水合后补读一次 */
  initial: string | null
  poll?: boolean
}) {
  const [announcement, setAnnouncement] = useState(initial ?? '')
  // 根加载结果变了才覆盖；切换轮询不把已读到的新内容重置回打开时的值
  /** 最近一次读取或保存的序号：只认最新的，晚到的旧读取结果丢弃 */
  const latest = useRef(0)
  useEffect(() => {
    latest.current += 1
    if (initial !== null) {
      setAnnouncement(initial)
      return
    }
    const request = latest.current
    let active = true
    void getAnnouncement()
      .then((value) => {
        if (active && value !== null && request === latest.current) setAnnouncement(value)
      })
      .catch(() => {
        // 服务端已记录读取失败；保留当前内容，轮询时再读取。
      })
    return () => {
      active = false
    }
  }, [initial])
  useEffect(() => {
    const onSaved = (event: Event) => {
      // 保存后作废已发出的读取：它们读到的可能是保存前的旧公告
      latest.current += 1
      setAnnouncement((event as CustomEvent<string>).detail)
    }
    window.addEventListener(ANNOUNCEMENT_SAVED_EVENT, onSaved)
    return () => window.removeEventListener(ANNOUNCEMENT_SAVED_EVENT, onSaved)
  }, [])
  const lastPoll = useRef(poll)
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setInterval> | undefined
    const refresh = () => {
      latest.current += 1
      const request = latest.current
      void getAnnouncement()
        .then((value) => {
          // null 表示服务端这次没在截止时间内读到，保留当前内容
          if (active && value !== null && request === latest.current) setAnnouncement(value)
        })
        .catch(() => {
          // 服务端已记录读取失败；保留当前内容，下次时机再读取。
        })
    }
    // 首次挂载用根加载给的内容；之后进出后台（poll 变化）时读一次
    if (lastPoll.current !== poll) refresh()
    lastPoll.current = poll
    const start = () => {
      if (poll && timer === undefined) timer = setInterval(refresh, ANNOUNCEMENT_POLL_INTERVAL_MS)
    }
    const stop = () => {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
    }
    const onVisibilityChange = () => {
      if (document.hidden) return stop()
      refresh()
      start()
    }
    if (!document.hidden) start()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      active = false
      stop()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [poll])
  // 全空格视为没有公告，不渲染空白横幅
  if (!announcement.trim()) return null
  return (
    <aside
      aria-label={m.site_announcement()}
      role="status"
      className="border-b bg-muted px-6 py-3 text-center whitespace-pre-wrap"
    >
      {announcement}
    </aside>
  )
}
