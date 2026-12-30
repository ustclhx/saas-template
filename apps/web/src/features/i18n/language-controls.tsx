import { Button, LanguageMenu, type LanguageMenuItem } from '@saas/ui'
import { X } from '@saas/ui/icons'
import { useLocation } from '@tanstack/react-router'
import { type MouseEvent, useEffect, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { getLocale, isLocale, type Locale } from '../../paraglide/runtime.js'
import { pageAccountId } from '../auth/page-account.ts'
import { languageOptions } from '../seo/alternates.ts'
import { isAppAreaPath, NOT_FOUND_PATH } from './app-area.ts'
import { rememberHomeLocale, signedInHint } from './home-locale.ts'
import { usePageAlternates } from './page-alternates.ts'
import { usePageLocale } from './page-locale.ts'
import { saveLanguagePreference } from './preference.functions.ts'
import { rememberLocale } from './preference.ts'

/** 语言的自称（如「中文」「English」）；后台语言切换同样使用 */
export function languageName(locale: string): string {
  return new Intl.DisplayNames([locale], { type: 'language' }).of(locale) ?? locale
}

/**
 * 语言切换器（multilingual-seo 4.3，设计稿 multilingual-seo/Switcher 方案 A）：链接菜单，每项是普通
 * `<a href hreflang>`，只列本页 hreflang 中真实存在的语言版本；应用区列出全部语言，选择后写 Cookie 并保存到账号。
 * 默认固定在左下角（仅 md 及以上；手机端改由页脚设置行 SiteSettings 渲染）；
 * `placement="bare"` 用于设置行、工作台侧栏和认证页等自带位置的容器，底色与内边距由 `className` 补。
 * 外层带 data-link-zone="nav"：语言切换属于导航层，链接图检查不把它计为正文链接。
 *
 * 点击某一项：
 * - 浏览器端写 Paraglide Cookie（应用区按它选语言），公开页不产生服务端 Set-Cookie；
 * - 应用区，或客户端认为已登录（home-locale.ts 的登录信号）时，先保存到账号设置再跳转，其他设备的应用区随之生效；
 *   已登录时同时写首页记住语言的标记（ML-09）。匿名访客不请求服务端，由链接直接跳转。
 */
export function LanguageControls({
  placement = 'floating',
  className = '',
  query = () => '',
}: {
  placement?: 'floating' | 'bare'
  className?: string
  /** 该语言版本地址后面要带的查询串（含 `?`）；不传时只带路径 */
  query?: (locale: Locale) => string
} = {}) {
  const floating = placement === 'floating'
  // 守卫改写成 404 的地址没有其他语言版本，切换语言时去那种语言的首页
  const pathname = useLocation({
    select: (location) => (location.pathname.startsWith(NOT_FOUND_PATH) ? '/' : location.pathname),
  })
  const alternates = usePageAlternates()
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const locale = getLocale()
  // 换号提示与关闭按钮按本页语言显示，不随另一标签页改掉的共用语言 Cookie 变（page-locale.ts）
  const pageLocale = usePageLocale(pathname)
  const appArea = isAppAreaPath(pathname)
  const items: LanguageMenuItem[] = languageOptions({ locale, pathname, alternates, appArea }).map(
    (option) => ({
      ...option,
      href: option.href + query(option.locale),
      label: languageName(option.locale),
    }),
  )
  useEffect(() => setReady(true), [])

  async function save(next: Locale, href: string) {
    setBusy(true)
    setError(null)
    try {
      const accountUserId = pageAccountId()
      const result = await saveLanguagePreference({
        data: { locale: next, ...(accountUserId && { accountUserId }) },
      })
      if (!result.ok) {
        // 会话失效、封禁或另一标签页换了账号：账号语言没改，本地语言标记也不动，页面保持原语言
        setError(
          result.code === 'SESSION_REQUIRED'
            ? m.account_errors_session_required({}, { locale: pageLocale })
            : result.code === 'USER_BANNED'
              ? m.account_errors_user_banned({}, { locale: pageLocale })
              : m.account_errors_account_switched({}, { locale: pageLocale }),
        )
        setBusy(false)
        return
      }
      rememberLocale(next)
      rememberHomeLocale(next)
      // 完整导航让账号语言、SSR 与客户端同时刷新；应用区停留在当前地址（含查询参数）
      window.location.assign(appArea ? window.location.href : href)
    } catch {
      setError(m.i18n_save_failed({}, { locale: pageLocale }))
      setBusy(false)
    }
  }

  function select(item: LanguageMenuItem, event: MouseEvent<HTMLElement>) {
    if (!isLocale(item.locale)) return
    const next = item.locale
    if (busy) {
      event.preventDefault()
      return
    }
    if (appArea || signedInHint()) {
      // 写账号设置成功后再更新本地语言标记（save）
      event.preventDefault()
      void save(next, item.href)
      return
    }
    rememberLocale(next)
    rememberHomeLocale(next)
    // 其他情况：普通链接自行跳转
  }

  return (
    <>
      <div
        data-link-zone="nav"
        className={
          floating
            ? 'fixed bottom-4 left-4 z-(--z-sticky) rounded-md max-md:hidden bg-background px-3 py-2 text-body shadow-sm print:hidden'
            : `inline-flex w-fit text-body ${className}`
        }
      >
        <LanguageMenu
          label={m.i18n_language()}
          items={items}
          disabled={!ready || busy}
          className="w-full"
          onItemClick={select}
        />
      </div>
      {error &&
        (floating ? (
          // 浮在页面内容之上：窄桌面时会盖住左侧的表单，所以带关闭按钮，关掉后下面的内容即可点击
          <div className="fixed bottom-20 left-4 z-(--z-sticky) flex max-w-64 items-start gap-1 rounded-md bg-background py-1 pr-1 pl-3 shadow-sm max-md:hidden print:hidden">
            <p role="alert" className="py-1 text-body text-destructive">
              {error}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={m.i18n_error_dismiss({}, { locale: pageLocale })}
              onClick={() => setError(null)}
            >
              <X aria-hidden="true" />
            </Button>
          </div>
        ) : (
          <p role="alert" className="text-destructive text-body">
            {error}
          </p>
        ))}
    </>
  )
}
