import { LanguageMenu, type LanguageMenuItem } from '@saas/ui'
import { useLocation } from '@tanstack/react-router'
import { type MouseEvent, useEffect, useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { getLocale, locales } from '../../paraglide-admin/runtime.js'
import { languageName } from '../i18n/language-controls.tsx'
import { ThemeToggle } from '../theme/theme-toggle.tsx'
import { adminLocaleCookie, isAdminLocale, savedAdminLocale } from './admin-locale.ts'

/**
 * 后台语言切换（admin-charts-console 决策 4）：固定中英文，不论站点是否开启多语言都显示。
 * 管理员主动选择时才写后台语言 Cookie（admin_locale）并刷新，不改账号的前台语言。
 */
export function AdminLanguageMenu() {
  const href = useLocation({ select: (location) => location.href })
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const current = getLocale()
  const items: LanguageMenuItem[] = locales.map((locale) => ({
    locale,
    label: languageName(locale),
    href,
    current: locale === current,
  }))

  function select(item: LanguageMenuItem, event: MouseEvent<HTMLElement>) {
    event.preventDefault()
    // 当前显示的可能只是按浏览器语言推断的：选中它也要记住，只有已经保存了同一个值才什么都不做
    if (!isAdminLocale(item.locale) || savedAdminLocale(document.cookie) === item.locale) return
    // biome-ignore lint/suspicious/noDocumentCookie: 记住管理员的选择后立即整页刷新，服务端按 Cookie 重新渲染。
    document.cookie = adminLocaleCookie(item.locale, window.location.protocol === 'https:')
    window.location.reload()
  }

  return (
    <div className="inline-flex w-fit rounded-md bg-background px-3 py-1.5 text-body shadow-xs">
      <LanguageMenu
        label={m.admin_language()}
        items={items}
        disabled={!ready}
        className="w-full"
        onItemClick={select}
      />
    </div>
  )
}

/**
 * 后台页面的 <html lang> 跟随后台语言。直接打开后台时服务端已按后台语言输出（document-lang.isomorphic.ts）；
 * 从站点页面导航进来时这里改为后台语言，离开时还原为进来前的站点语言（直接打开后台时不用还原，
 * 离开时根布局按站点语言重新渲染）。根布局不引用后台文案运行时，以免进入公开页的脚本。
 */
export function useAdminDocumentLang() {
  useEffect(() => {
    const html = document.documentElement
    const previous = html.lang
    const locale = getLocale()
    if (previous === locale) return
    html.lang = locale
    return () => {
      html.lang = previous
    }
  }, [])
}

/** 带后台语言文案的主题切换（浅色 / 深色 / 跟随系统） */
export function AdminThemeToggle() {
  return (
    <ThemeToggle
      labels={{
        group: m.theme_toggle_label(),
        light: m.theme_light(),
        dark: m.theme_dark(),
        system: m.theme_system(),
      }}
    />
  )
}
