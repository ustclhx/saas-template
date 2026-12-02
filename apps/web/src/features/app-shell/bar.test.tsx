import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  AppShellBar,
  AppShellBarContext,
  TopbarPageTitle,
  useAppShellBarAvailable,
} from './bar.tsx'

function Probe() {
  return <span>{useAppShellBarAvailable() ? 'shell' : 'none'}</span>
}

describe('AppShellBar', () => {
  it('不在工作台壳中（顶部布局）时不渲染，页面据此自行渲染工具条', () => {
    const html = renderToStaticMarkup(
      <>
        <Probe />
        <AppShellBar title="章节" actions={<button type="button">导出</button>} />
      </>,
    )
    expect(html).toBe('<span>none</span>')
  })

  it('服务端首屏插槽尚未挂载时不输出内容，壳显示默认标题', () => {
    const slots = { title: null, actions: null, progress: null }
    const html = renderToStaticMarkup(
      <AppShellBarContext.Provider value={slots}>
        <Probe />
        <AppShellBar title="章节" progress={<div role="progressbar" />} />
      </AppShellBarContext.Provider>,
    )
    expect(html).toBe('<span>shell</span>')
  })

  it('页面标题：侧边栏布局下正文不重复顶部条的标题，顶部布局下渲染唯一的 h1（heading-lg）', () => {
    const slots = { title: null, actions: null, progress: null }
    const inShell = renderToStaticMarkup(
      <AppShellBarContext.Provider value={slots}>
        <TopbarPageTitle>API Keys</TopbarPageTitle>
      </AppShellBarContext.Provider>,
    )
    expect(inShell).toBe('')
    expect(renderToStaticMarkup(<TopbarPageTitle>API Keys</TopbarPageTitle>)).toBe(
      '<h1 class="text-heading-lg font-semibold">API Keys</h1>',
    )
    expect(
      renderToStaticMarkup(<TopbarPageTitle className="mb-6">Workspace settings</TopbarPageTitle>),
    ).toBe('<h1 class="text-heading-lg font-semibold mb-6">Workspace settings</h1>')
  })
})
