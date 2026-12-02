import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AppShellBarContext } from '../app-shell/bar.tsx'
import { ApiKeysPageTitle } from './page-title.tsx'

describe('API Keys 页标题', () => {
  it('侧边栏布局下顶部条已是页名标题，正文不重复同名标题', () => {
    const html = renderToStaticMarkup(
      <AppShellBarContext.Provider value={{ title: null, actions: null, progress: null }}>
        <ApiKeysPageTitle />
      </AppShellBarContext.Provider>,
    )
    expect(html).toBe('')
  })

  it('顶部布局下页面自己渲染标题（heading-lg，24）', () => {
    expect(renderToStaticMarkup(<ApiKeysPageTitle />)).toBe(
      '<h2 class="text-heading-lg font-semibold">API Keys</h2>',
    )
  })
})
