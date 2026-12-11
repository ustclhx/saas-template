import { useEffect, useRef } from 'react'

/** 跟踪组件是否仍挂载：跨导航返回的异步写入据此跳过状态更新与页面跳转 */
export function useMountedRef() {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}
