import { useEffect, useLayoutEffect, useRef } from 'react'

/** 浏览器用 useLayoutEffect 在提交阶段同步清理（防并发切页时旧 Promise 在被动副作用前恢复）；SSR 回退到 useEffect */
export const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

/** 跟踪组件是否仍挂载：跨导航返回的异步写入据此跳过状态更新与页面跳转 */
export function useMountedRef() {
  const mounted = useRef(true)
  useIsomorphicLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}
