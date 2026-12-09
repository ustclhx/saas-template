import { useEffect, useRef, useState } from 'react'

/**
 * 横向滚动区右侧还有没露出的内容时为 true，用于右缘渐隐提示还能横滑。
 * 图表的留存表（charts/retention.tsx）有同样的逻辑；charts 目录要整体同步到总控台，不能引用 lib，所以各写一份。
 */
export function useMoreOnRight<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T>(null)
  const [more, setMore] = useState(false)
  useEffect(() => {
    const scroller = ref.current
    if (!scroller || !active) {
      setMore(false)
      return
    }
    const update = () => {
      setMore(scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1)
    }
    update()
    scroller.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(scroller)
    return () => {
      scroller.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [active])
  return [ref, more] as const
}
