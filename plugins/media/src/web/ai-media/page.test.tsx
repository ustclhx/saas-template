import { AppShellBarContext } from '@web/features/app-shell/bar.tsx'
import { m } from '@web/paraglide/messages.js'
import type { ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MediaSubmitPage } from './page.tsx'

// 没有可用模型时只渲染标题与空状态，不需要路由上下文
const page = { models: [], files: [] } as unknown as ComponentProps<typeof MediaSubmitPage>['page']
const title = `<h1 class="text-heading-lg font-semibold">${m.media_title()}</h1>`

describe('生成媒体页标题（设计规范 §6）', () => {
  it('侧边栏布局下正文不渲染页面标题（标题在顶部条，由路由 staticData 声明）', () => {
    const html = renderToString(
      <AppShellBarContext.Provider value={{ title: null, actions: null, progress: null }}>
        <MediaSubmitPage page={page} />
      </AppShellBarContext.Provider>,
    )
    expect(html).not.toContain(title)
    expect(html).toContain(m.media_empty())
  })

  it('顶部布局下由正文渲染页面 h1（heading-lg）', () => {
    expect(renderToString(<MediaSubmitPage page={page} />)).toContain(title)
  })
})
