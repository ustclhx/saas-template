import { afterEach, describe, expect, it } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { baseLocale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'
import { Route as AccountRoute } from '../../routes/account/index.tsx'
import { Route as SettingsRoute } from '../../routes/app/$slug/settings.tsx'

afterEach(() => overwriteGetLocale(() => baseLocale))

const title = async (route: { options: { head?: unknown } }) => {
  const head = route.options.head as () => { meta: { title?: string }[] }
  return (await head()).meta.find((item) => item.title)?.title
}

describe('两个设置页的浏览器标题与各自入口同名', () => {
  for (const locale of locales)
    it(locale, async () => {
      overwriteGetLocale(() => locale)
      expect(await title(SettingsRoute)).toBe(m.app_workspace_settings())
      expect(await title(AccountRoute)).toBe(m.app_shell_account_settings())
      expect(m.app_workspace_settings()).not.toBe(m.app_shell_account_settings())
    })
})
