import { linkOptions } from '@tanstack/react-router'
import webPlugins from '../../plugins.gen.ts'
import type { FileRoutesByTo } from '../../routeTree.gen.ts'
import { templateConfig } from '../../server/template-config.ts'
import { pluginAdminNav, pluginAdminSections } from '../plugins/extensions.ts'
import { ADMIN_COPY } from './copy.ts'

/**
 * 后台导航：8 个栏目，同栏目的页面在顶部用页内标签切换（admin-charts-console 决策 5）。
 * 旧地址都保留，按地址找到所在栏目与标签高亮。新增后台页面时把它加进对应栏目的标签；
 * 列表页的分页与筛选放在 search 参数中，入口链接从第一页开始。标签取自 ADMIN_COPY，按后台语言显示；
 * 插件的栏目与标签文字由服务端按文案键取好（getAdminViewer 的 navLabels）。
 */
/** 页内标签：一个后台页面的入口链接 */
export interface AdminNavTab {
  to: Extract<keyof FileRoutesByTo, '/admin' | `/admin/${string}`>
  search?: Record<string, unknown>
  label: string
  /** 地址不在 to 之下、但属于这个标签的页面路径前缀（如待确认详情 /admin/confirm/<id>） */
  matches?: readonly `/admin/${string}`[]
}

export interface AdminNavSection {
  id: string
  label: string
  /** 侧栏位置，见 AdminSectionDecl.order */
  order: number
  tabs: AdminNavTab[]
}

function coreSections(): AdminNavSection[] {
  const { nav } = ADMIN_COPY
  return [
    {
      id: 'overview',
      label: nav.overview,
      order: 10,
      tabs: [...linkOptions([{ to: '/admin', label: nav.overview }])],
    },
    {
      id: 'users',
      label: nav.users,
      order: 20,
      tabs: [
        ...linkOptions([
          { to: '/admin/users', search: { offset: 0 }, label: nav.usersTab },
          {
            to: '/admin/workspaces',
            search: { offset: 0 },
            label: nav.workspaces,
          },
          { to: '/admin/credits', search: { offset: 0 }, label: nav.credits },
          ...(templateConfig.features.waitlist
            ? [
                {
                  to: '/admin/waitlist' as const,
                  search: { offset: 0 },
                  label: nav.waitlist,
                },
              ]
            : []),
        ]),
      ],
    },
    {
      id: 'orders',
      label: nav.orders,
      order: 30,
      tabs: [
        ...linkOptions([
          {
            to: '/admin/billing',
            search: { offset: 0 },
            label: nav.payments,
          },
          {
            to: '/admin/billing/purchases',
            search: { offset: 0 },
            label: nav.purchases,
          },
          {
            to: '/admin/billing/subscriptions',
            search: { offset: 0 },
            label: nav.subscriptions,
          },
          {
            to: '/admin/billing/refunds',
            search: { offset: 0 },
            label: nav.refunds,
          },
        ]),
      ],
    },
    {
      id: 'models',
      label: nav.models,
      order: 50,
      tabs: [
        ...linkOptions([
          { to: '/admin/models', search: { offset: 0 }, label: nav.modelsTab },
          {
            to: '/admin/billing/plans',
            search: { offset: 0 },
            label: nav.plans,
          },
          {
            to: '/admin/feedback',
            search: { offset: 0 },
            label: nav.feedback,
          },
        ]),
      ],
    },
    {
      id: 'settings',
      label: nav.settings,
      order: 60,
      tabs: [...linkOptions([{ to: '/admin/settings', label: nav.settings }])],
    },
    {
      id: 'audit',
      label: nav.audit,
      order: 70,
      tabs: [...linkOptions([{ to: '/admin/audit', search: { offset: 0 }, label: nav.audit }])],
    },
    {
      id: 'developer',
      label: nav.developer,
      order: 80,
      tabs: [
        ...linkOptions([
          {
            to: '/admin/billing/webhooks',
            search: { offset: 0 },
            label: nav.webhooks,
          },
        ]),
      ],
    },
  ]
}

function enabled(to: string) {
  if (to.startsWith('/admin/billing')) return templateConfig.billing.enabled
  if (to === '/admin/models' || to === '/admin/feedback') return templateConfig.billing.enabled
  if (to === '/admin/credits') return templateConfig.credits.enabled
  return true
}

/** 启用插件在该栏目登记的标签（plugins.gen.ts），追加在栏目末尾 */
function pluginTabs(section: string, labels: Record<string, string>): AdminNavTab[] {
  return pluginAdminNav(webPlugins, section).map((item) => ({
    to: item.to,
    ...(item.search && { search: item.search }),
    ...(item.matches && { matches: item.matches }),
    label: labels[item.label] ?? item.label,
  }))
}

/**
 * 侧栏栏目，按位置排序：按模板开关去掉关闭的标签，加上插件标签与插件栏目；栏目的全部标签都关闭时栏目不显示。
 * 栏目入口是它的第一个标签。
 */
export function getAdminSections(labels: Record<string, string> = {}): AdminNavSection[] {
  const core = coreSections()
  const coreIds = new Set(core.map((section) => section.id))
  const sections: AdminNavSection[] = [
    ...core,
    // 与核心栏目同名的插件栏目不生效（类型与插件检查都会报出），避免侧栏出现两个同 id 栏目
    ...pluginAdminSections(webPlugins)
      .filter((section) => !coreIds.has(section.id))
      .map((section) => ({
        id: section.id,
        label: labels[section.label] ?? section.label,
        order: section.order,
        tabs: [],
      })),
  ]
  return withoutConflictingMatches(
    sections
      .map((section) => ({
        ...section,
        tabs: [...section.tabs.filter((tab) => enabled(tab.to)), ...pluginTabs(section.id, labels)],
      }))
      .filter((section) => section.tabs.length > 0)
      .sort((a, b) => a.order - b.order),
  )
}

/**
 * 标签登记的 matches 与其他标签的地址或 matches 相同的冲突：同一地址会被两个标签认领。
 * 单测对启用的插件逐项核对；运行时去掉冲突的那条 matches，保住真实地址的高亮。
 */
export function adminTabConflicts(sections: readonly AdminNavSection[]): string[] {
  const owners = new Map<string, string>()
  for (const section of sections) for (const tab of section.tabs) owners.set(tab.to, tab.to)
  const problems: string[] = []
  for (const section of sections)
    for (const tab of section.tabs)
      for (const prefix of tab.matches ?? []) {
        const owner = owners.get(prefix)
        if (owner) problems.push(`${tab.to} 的 matches「${prefix}」与 ${owner} 冲突`)
        else owners.set(prefix, tab.to)
      }
  return problems
}

function withoutConflictingMatches(sections: AdminNavSection[]): AdminNavSection[] {
  const taken = new Set(sections.flatMap((section) => section.tabs.map((tab) => tab.to as string)))
  return sections.map((section) => ({
    ...section,
    tabs: section.tabs.map((tab) => {
      if (!tab.matches) return tab
      const matches = tab.matches.filter((prefix) => !taken.has(prefix))
      for (const prefix of matches) taken.add(prefix)
      const { matches: _all, ...rest } = tab
      return matches.length > 0 ? { ...rest, matches } : rest
    }),
  }))
}

/** 路径落在前缀之下时返回前缀长度，否则 -1 */
function prefixLength(prefix: string, pathname: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`) ? prefix.length : -1
}

/**
 * 地址落在标签下时返回匹配长度（越长越具体），否则 -1。概况只认 /admin 本身（以及并入概况的旧指标页），
 * 其余按路径前缀，含标签登记的 matches（详情页地址不在列表地址之下时）。
 */
function tabMatch(tab: AdminNavTab, pathname: string) {
  if (tab.to === '/admin')
    return pathname === '/admin' || pathname === '/admin/metrics' ? tab.to.length : -1
  // 真实地址按长度加半分：与同长的 matches 相比，真实地址优先
  const own = prefixLength(tab.to, pathname)
  return Math.max(
    own < 0 ? -1 : own + 0.5,
    ...(tab.matches ?? []).map((prefix) => prefixLength(prefix, pathname)),
  )
}

/**
 * 当前地址所在的栏目与标签：取匹配最长的标签（/admin/billing/plans 属于模型栏目，不是订单与退款），
 * 同长时真实地址优先于别的标签登记的 matches。详情页（如 /admin/users/<id>）归到列表页的标签。
 */
export function findAdminSection(sections: readonly AdminNavSection[], pathname: string) {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  let best: { section: AdminNavSection; tab: AdminNavTab; length: number } | undefined
  for (const section of sections)
    for (const tab of section.tabs) {
      const length = tabMatch(tab, path)
      if (length >= 0 && (!best || length > best.length)) best = { section, tab, length }
    }
  return best && { section: best.section, tab: best.tab }
}

/** 栏目徽标：下属各标签待处理数量之和 */
export function sectionCount(section: AdminNavSection, counts: Record<string, number>) {
  return section.tabs.reduce((sum, tab) => sum + (counts[tab.to] ?? 0), 0)
}

/**
 * 插件导航项的待处理数量，键为路由路径。只在后台布局加载器中调用；单项读取失败时省略该项，
 * 不影响导航与页面（数量只是提示）。
 */
export async function loadAdminNavCounts(): Promise<Record<string, number>> {
  const entries = webPlugins
    .flatMap(({ entry }) => entry.adminNav ?? [])
    .filter((item) => item.count !== undefined)
  const counts = await Promise.all(
    entries.map(async (item) => {
      try {
        return [item.to, (await item.count?.()) ?? 0] as const
      } catch {
        return [item.to, 0] as const
      }
    }),
  )
  return Object.fromEntries(counts.filter(([, count]) => count > 0))
}
