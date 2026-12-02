import { useAppShellBarAvailable } from '../app-shell/bar.tsx'

/**
 * API Keys 页标题：侧边栏布局下工作台顶部条的默认标题已是页名 h1，正文不再重复（设计规范 §6）；
 * 顶部布局没有该插槽，由页面自己渲染。
 */
export function ApiKeysPageTitle() {
  if (useAppShellBarAvailable()) return null
  return <h2 className="text-heading-lg font-semibold">API Keys</h2>
}
