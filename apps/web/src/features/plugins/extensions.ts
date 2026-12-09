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

/** 核心后台栏目 id（features/admin/nav.ts 的 8 栏目里除插件栏目外的部分） */
export const CORE_ADMIN_SECTIONS = [
  'overview',
  'users',
  'orders',
  'models',
  'settings',
  'audit',
  'developer',
] as const

/** 0.x 后台分组 → 新栏目（docs/upgrades/admin-nav-sections-draft.md） */
const OLD_ADMIN_GROUPS: Record<string, string> = {
  people: 'users',
  billing: 'orders',
  ai: 'models',
  operations: 'developer（开发与对接）或 audit（记录类）',
}

/**
 * 插件后台菜单所属栏目必须是核心栏目或某个插件已声明的栏目；否则该菜单在后台不显示。
 * 返回每处问题的说明（单元测试对启用的插件逐项核对），旧分组名给出对应的新栏目。
 */
export function adminNavSectionProblems(plugins: readonly WebPluginRegistration[]): string[] {
  const known = new Set<string>([
    ...CORE_ADMIN_SECTIONS,
    ...pluginAdminSections(plugins).map((section) => section.id),
  ])
  const problems: string[] = []
  for (const { id, entry } of plugins)
    for (const item of entry.adminNav ?? []) {
      if (known.has(item.section)) continue
      const old = OLD_ADMIN_GROUPS[item.section]
      problems.push(
        `插件 ${id} 的后台菜单 ${item.to} 写了不存在的栏目「${item.section}」` +
          (old
            ? `：这是 0.x 的旧分组，改为 section: ${old}（docs/upgrades/admin-nav-sections-draft.md）`
            : `：改用核心栏目（${CORE_ADMIN_SECTIONS.join('、')}），或先在 adminSections 声明该栏目`),
      )
    }
  return problems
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
