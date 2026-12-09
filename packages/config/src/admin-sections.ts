/**
 * 后台栏目规则（admin-charts-console 决策 5、6）：插件后台菜单挂在哪个栏目、插件能新建什么栏目。
 * web 的插件扩展单测（extensions.ts）与插件检查（scripts/check-plugins.mjs）共用这一份规则与报错文字。
 */

/** 核心栏目 id，侧栏顺序见 apps/web/src/features/admin/nav.ts */
export const ADMIN_CORE_SECTIONS = [
  'overview',
  'users',
  'orders',
  'models',
  'settings',
  'audit',
  'developer',
] as const
export type AdminCoreSection = (typeof ADMIN_CORE_SECTIONS)[number]

/** 0.x 的后台分组 → 新栏目（docs/upgrades/admin-nav-sections-draft.md） */
export const ADMIN_LEGACY_GROUPS: Readonly<Record<string, string>> = {
  people: 'users',
  billing: 'orders（套餐与模型类放 models，Webhook 类放 developer）',
  ai: 'models',
  operations: 'developer（开发与对接）或 audit（记录类）',
}

export interface AdminSectionUse {
  /** 插件 id */
  readonly plugin: string
  /** 菜单地址，用于报错定位 */
  readonly to: string
  readonly section: string
  /** 菜单登记的详情页路径前缀 */
  readonly matches?: readonly string[]
}

export interface AdminSectionDeclaration {
  readonly plugin: string
  readonly id: string
}

const UPGRADE_DOC = 'docs/upgrades/admin-nav-sections-draft.md'

/**
 * 栏目登记的问题：插件新建的栏目不能与核心栏目或其他插件的栏目同名（同名会在侧栏出现两个同 id 栏目）；
 * 菜单所属栏目必须是核心栏目或某个插件新建的栏目（否则菜单不显示），写的是 0.x 旧分组名时报出对应的新栏目。
 */
export function adminSectionProblems(input: {
  readonly nav: readonly AdminSectionUse[]
  readonly sections: readonly AdminSectionDeclaration[]
}): string[] {
  const problems: string[] = []
  const core = new Set<string>(ADMIN_CORE_SECTIONS)
  const owners = new Map<string, string>()
  for (const { plugin, id } of input.sections) {
    if (core.has(id))
      problems.push(
        `插件 ${plugin} 的 adminSections 声明了与核心栏目同名的「${id}」：核心栏目不用声明，直接在 adminNav 写 section: '${id}'`,
      )
    else if (owners.has(id))
      problems.push(
        `插件 ${plugin} 的 adminSections 声明的「${id}」已由插件 ${owners.get(id)} 声明：栏目 id 不能重复，改用另一个 id 或挂到已有栏目`,
      )
    else owners.set(id, plugin)
  }
  for (const { plugin, to, section } of input.nav) {
    if (core.has(section) || owners.has(section)) continue
    const legacy = ADMIN_LEGACY_GROUPS[section]
    problems.push(
      `插件 ${plugin} 的后台菜单 ${to} 写了不存在的栏目「${section}」` +
        (legacy
          ? `：这是 0.x 的旧分组，改为 section: ${legacy}（${UPGRADE_DOC}）`
          : `：改用核心栏目（${ADMIN_CORE_SECTIONS.filter((id) => id !== 'overview').join('、')}），或先在 adminSections 声明该栏目`),
    )
  }
  return problems
}

/**
 * 菜单登记的 matches 冲突（读插件原始登记，不是运行时过滤后的导航）：与核心后台地址、其他菜单的地址或
 * 其他 matches 相同时，同一地址会被两个标签认领。运行时会丢掉冲突的那条 matches 保住真实地址的高亮，
 * 所以只能在检查里报出来。core 为核心后台页面地址。
 */
export function adminMatchProblems(input: {
  readonly core: readonly string[]
  readonly nav: readonly AdminSectionUse[]
}): string[] {
  const owners = new Map<string, string>()
  for (const address of input.core) owners.set(address, `核心后台地址 ${address}`)
  for (const { plugin, to } of input.nav)
    if (!owners.has(to)) owners.set(to, `插件 ${plugin} 的后台菜单 ${to}`)
  const problems: string[] = []
  for (const { plugin, to, matches } of input.nav)
    for (const prefix of matches ?? []) {
      const owner = owners.get(prefix)
      if (owner)
        problems.push(
          `插件 ${plugin} 的后台菜单 ${to} 登记的 matches「${prefix}」与${owner}冲突：同一地址会被两个标签认领，去掉这条 matches 或改成只属于本菜单的路径前缀`,
        )
      else owners.set(prefix, `插件 ${plugin} 的后台菜单 ${to} 登记的 matches`)
    }
  return problems
}
