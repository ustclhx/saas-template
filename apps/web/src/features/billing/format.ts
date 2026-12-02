import { m } from '../../paraglide/messages.js'
import { getLocale } from '../../paraglide/runtime.js'

// 账单与用量页共用的日期格式：按当前语言、固定 UTC（服务端与浏览器输出一致，避免水合差异）。
// 单独成文件，用量页引用时不把账单区块组件带进它的分包。

export const formatBillingDate = (value: Date | string | null) =>
  value
    ? new Date(value).toLocaleDateString(getLocale(), { timeZone: 'UTC', dateStyle: 'medium' })
    : m.billing_page_pending()

export const formatBillingDateTime = (value: Date | string) =>
  new Date(value).toLocaleString(getLocale(), {
    timeZone: 'UTC',
    dateStyle: 'medium',
    timeStyle: 'short',
  })
