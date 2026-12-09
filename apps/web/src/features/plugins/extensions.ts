// 把生成文件中的插件入口合并到核心注册表；纯函数，便于单元测试。
import type { WebAiRuntime } from '../../server/runtime.ts'
import type { ToolRenderer } from '../ai/tool-renderers.ts'
import type { AppNavGroupId, AppNavItem } from '../app-shell/nav.ts'
import type {
  AdminNavEntry,
  AdminSectionDecl,
  PluginFetch,
  WebPluginRegistration,
} from './contract.ts'

/** 按插件 id 顺序（生成文件已排序）登记应用区导航；同 id 的条目后登记者覆盖 */
export function registerPluginAppNav(
  plugins: readonly WebPluginRegistration[],
  register: (input: { group: AppNavGroupId; items: AppNavItem[] }) => void,
) {
  for (const { entry } of plugins)
    for (const nav of entry.appNav ?? []) register({ group: nav.group, items: [...nav.items] })
}

/** 指定栏目的插件后台菜单，按 order（默认 100）与插件顺序排列 */
export function pluginAdminNav(
  plugins: readonly WebPluginRegistration[],
  section: string,
): AdminNavEntry[] {
  return plugins
    .flatMap(({ entry }) => entry.adminNav ?? [])
    .filter((item) => item.section === section)
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100) || a.index - b.index)
    .map(({ item }) => item)
}

/** 插件声明的后台栏目；同 id 只取先登记的一个 */
export function pluginAdminSections(plugins: readonly WebPluginRegistration[]): AdminSectionDecl[] {
  const sections = new Map<string, AdminSectionDecl>()
  for (const { entry } of plugins)
    for (const section of entry.adminSections ?? [])
      if (!sections.has(section.id)) sections.set(section.id, section)
  return [...sections.values()]
}

/** 插件后台菜单所属栏目与新建栏目，交给 @saas/config/admin-sections 的 adminSectionProblems 核对 */
export function adminSectionInputs(plugins: readonly WebPluginRegistration[]) {
  return {
    nav: plugins.flatMap(({ id, entry }) =>
      (entry.adminNav ?? []).map((item) => ({
        plugin: id,
        to: item.to,
        section: item.section,
        ...(item.matches && { matches: item.matches }),
      })),
    ),
    sections: plugins.flatMap(({ id, entry }) =>
      (entry.adminSections ?? []).map((section) => ({ plugin: id, id: section.id })),
    ),
  }
}

export function registerPluginToolRenderers(
  plugins: readonly WebPluginRegistration[],
  register: (toolName: string, renderer: ToolRenderer) => void,
) {
  for (const { entry } of plugins)
    for (const [toolName, renderer] of Object.entries(entry.toolRenderers ?? {}))
      register(toolName, renderer)
}

/** 依次调用插件的 fetch 前置处理；第一个返回 Response 的插件结束链路，都不处理时返回 undefined */
export async function runPluginFetch<Args extends unknown[]>(
  plugins: readonly { readonly id: string; readonly entry?: { fetch?: PluginFetch<Args> } }[],
  request: Request,
  ...args: Args
): Promise<Response | undefined> {
  for (const { entry } of plugins) {
    const response = await entry?.fetch?.(request, ...args)
    if (response) return response
  }
  return undefined
}

/** 装配 AI 工作流能力；按生成顺序采用首个可用的实现。 */
export function createPluginAiWorkflow<Args extends unknown[]>(
  plugins: readonly {
    readonly entry?: { createAiWorkflow?: (...args: Args) => WebAiRuntime['workflow'] }
  }[],
  ...args: Args
): WebAiRuntime['workflow'] {
  for (const { entry } of plugins) {
    const workflow = entry?.createAiWorkflow?.(...args)
    if (workflow?.available) return workflow
  }
  return { available: false }
}
