import { LanguageMenu, type LanguageMenuItem } from '@saas/ui'
import { useLocation } from '@tanstack/react-router'
import { type MouseEvent, useEffect, useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { getLocale, isLocale, locales, setLocale } from '../../paraglide-admin/runtime.js'
import { languageName } from '../i18n/language-controls.tsx'
import { ThemeToggle } from '../theme/theme-toggle.tsx'

/**
 * 后台语言切换（admin-charts-console 决策 4）：固定中英文，不论站点是否开启多语言都显示。
 * 只写后台语言 Cookie（admin_locale）并刷新，不改账号的前台语言。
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
    if (!isLocale(item.locale) || item.locale === current) return
    // Paraglide 写入 Cookie 后整页刷新，服务端与客户端按新语言重新渲染
    setLocale(item.locale)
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
 * 后台页面的 <html lang> 跟随后台语言：根布局按站点语言输出 lang，进入后台后改为后台语言，离开时还原，
 * 读屏软件按后台实际显示的语言朗读。根布局不引用后台文案运行时，以免进入公开页的脚本。
 */
export function useAdminDocumentLang() {
  useEffect(() => {
    const html = document.documentElement
    const previous = html.lang
    html.lang = getLocale()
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
