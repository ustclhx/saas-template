import { useState } from 'react'
import { getLocale, type Locale } from '../../paraglide/runtime.js'

/**
 * 本页渲染时的语言。应用区在浏览器里按语言 Cookie 取语言，而 Cookie 是各标签页共用的：
 * 另一标签页换成语言不同的账号后，旧页面之后再取 getLocale() 会得到新账号的语言。
 * 旧页面上「账号已切换」等提示要按本页语言显示：取一次存下，传给 m.<键>({}, { locale })。
 *
 * 挂在根布局、站内导航时不卸载的组件（语言菜单）必须传 pathname：换到另一页时按新页重新取，
 * 否则从英文定价页进入中文帐户页后仍会用英文。随页面卸载的组件不用传。
 */
export function usePageLocale(pathname?: string): Locale {
  const [page, setPage] = useState(() => ({ pathname, locale: getLocale() }))
  if (page.pathname === pathname) return page.locale
  const next = { pathname, locale: getLocale() }
  setPage(next)
  return next.locale
}
