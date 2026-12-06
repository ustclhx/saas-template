import { useEffect } from 'react'
import { holdReload } from './chunk-reload.ts'

/** 写操作进行中（busy 为真）时，脚本分块失效也不自动刷新页面，避免打断结账、退款等提交 */
export function useHoldReload(busy: boolean) {
  useEffect(() => (busy ? holdReload() : undefined), [busy])
}
