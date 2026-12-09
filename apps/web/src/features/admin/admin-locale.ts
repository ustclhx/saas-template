/**
 * 后台语言（admin-charts-console 决策 4）：固定中英文，与站点前台的语言各自识别。
 * 解析只在服务端做一次（请求到达时与后台布局取管理员信息时用同一函数），结果随管理员信息交给浏览器，
 * 浏览器不再自己按 navigator.languages 推断，也不在首次显示时写 Cookie；只有管理员在侧栏主动选择才写。
 * 本模块不引用文案运行时，服务端请求处理与后台页面都可以用。
 */
export const ADMIN_LOCALES = ['en', 'zh'] as const
export type AdminLocale = (typeof ADMIN_LOCALES)[number]
export const ADMIN_BASE_LOCALE: AdminLocale = 'en'
export const ADMIN_LOCALE_COOKIE = 'admin_locale'
/** 与站点语言 Cookie 同一有效期（400 天） */
const ADMIN_LOCALE_COOKIE_MAX_AGE = 34_560_000

export function isAdminLocale(value: unknown): value is AdminLocale {
  return (ADMIN_LOCALES as readonly unknown[]).includes(value)
}

/** 已保存的后台语言选择（Cookie `admin_locale`）；没选过或值无效时为 undefined */
export function savedAdminLocale(cookie: string): AdminLocale | undefined {
  const value = cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${ADMIN_LOCALE_COOKIE}=`))
    ?.slice(ADMIN_LOCALE_COOKIE.length + 1)
  return isAdminLocale(value) ? value : undefined
}

/** RFC 9110 §12.4.2 的权重：0 到 1，最多 3 位小数（不接受 1e0、0x1、.5 这类写法） */
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/

/**
 * Accept-Language 按权重从高到低（同权重保持原顺序）取第一个中文或英文：任何中文变体（zh-TW、zh-Hant-HK）都用中文。
 * 权重为 0 表示「不要这种语言」，跳过；权重不符合 RFC 9110 §12.4.2 格式的条目同样跳过。
 */
export function adminLocaleFromAcceptLanguage(header: string): AdminLocale | undefined {
  const entries = header
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.split(';').map((piece) => piece.trim())
      const qParam = params.find((param) => /^q\s*=/i.test(param))
      const raw = qParam?.replace(/^q\s*=\s*/i, '')
      const q = raw === undefined ? 1 : QVALUE.test(raw) ? Number(raw) : Number.NaN
      return { tag: tag.toLowerCase(), q, index }
    })
    .filter(({ tag, q }) => tag && tag !== '*' && q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)
  for (const { tag } of entries) {
    const language = tag.split('-')[0]
    if (isAdminLocale(language)) return language
  }
  return undefined
}

/** Cookie `admin_locale`（管理员主动选择）→ Accept-Language → 英文 */
export function resolveAdminLocale(headers: Pick<Headers, 'get'>): AdminLocale {
  return (
    savedAdminLocale(headers.get('cookie') ?? '') ??
    adminLocaleFromAcceptLanguage(headers.get('accept-language') ?? '') ??
    ADMIN_BASE_LOCALE
  )
}

/** 管理员在侧栏选择后台语言时写入的 Cookie */
export function adminLocaleCookie(locale: AdminLocale, secure: boolean): string {
  return `${ADMIN_LOCALE_COOKIE}=${locale}; Path=/; Max-Age=${ADMIN_LOCALE_COOKIE_MAX_AGE}; SameSite=Lax${secure ? '; Secure' : ''}`
}
