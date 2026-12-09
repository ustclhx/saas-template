import { adminMatchProblems } from '@saas/config/admin-sections'
import { describe, expect, it } from 'vitest'
import webPlugins from '../../plugins.gen.ts'
import type { WebPluginRegistration } from '../plugins/contract.ts'
import { adminSectionInputs } from '../plugins/extensions.ts'
import {
  type AdminNavSection,
  coreAdminAddresses,
  findAdminSection,
  getAdminSections,
} from './nav.ts'

// 夹具里用到插件页面（API 令牌、待本人确认）：生成项目去掉插件后这些地址不在路由类型里，按测试数据断言类型
const sections = [
  { id: 'overview', label: 'o', order: 10, tabs: [{ to: '/admin', label: 'o' }] },
  {
    id: 'orders',
    label: 'b',
    order: 30,
    tabs: [
      { to: '/admin/billing', label: 'p' },
      { to: '/admin/billing/refunds', label: 'r' },
    ],
  },
  { id: 'models', label: 'm', order: 50, tabs: [{ to: '/admin/billing/plans', label: 'pl' }] },
  {
    id: 'developer',
    label: 'd',
    order: 80,
    tabs: [
      { to: '/admin/api-tokens', label: 't' },
      { to: '/admin/confirmations', label: 'c', matches: ['/admin/confirm'] },
    ],
  },
] as unknown as AdminNavSection[]
const at = (path: string) => {
  const found = findAdminSection(sections, path)
  return found && `${found.section.id}:${found.tab.to}`
}

describe('后台导航按地址找栏目与标签', () => {
  it('概况只认 /admin 本身与旧指标页', () => {
    expect(at('/admin')).toBe('overview:/admin')
    expect(at('/admin/metrics')).toBe('overview:/admin')
    expect(at('/admin/settings')).toBeUndefined()
  })

  it('取最具体的标签：套餐可用模型属于模型栏目', () => {
    expect(at('/admin/billing/plans')).toBe('models:/admin/billing/plans')
    expect(at('/admin/billing/refunds/')).toBe('orders:/admin/billing/refunds')
    expect(at('/admin/billing')).toBe('orders:/admin/billing')
  })

  it('详情页按标签登记的 matches 归类，前缀只按整段路径匹配', () => {
    expect(at('/admin/confirm/0193')).toBe('developer:/admin/confirmations')
    expect(at('/admin/confirmations')).toBe('developer:/admin/confirmations')
    expect(at('/admin/confirmx')).toBeUndefined()
  })

  it('同长时真实地址优先于其他标签登记的 matches', () => {
    const withAlias: AdminNavSection[] = [
      {
        id: 'users',
        label: 'u',
        order: 20,
        tabs: [{ to: '/admin/users', label: 'u', matches: ['/admin/models'] }],
      },
      { id: 'models', label: 'm', order: 50, tabs: [{ to: '/admin/models', label: 'm' }] },
    ]
    expect(findAdminSection(withAlias, '/admin/models')?.section.id).toBe('models')
  })

  it('启用插件的原始登记：matches 不与核心地址、其他菜单或其他 matches 冲突；栏目 id 不重复', () => {
    expect(
      adminMatchProblems({ core: coreAdminAddresses(), nav: adminSectionInputs(webPlugins).nav }),
    ).toEqual([])
    const ids = getAdminSections().map((section) => section.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('插件登记冲突的 matches：检查报出插件、别名与冲突对象，导航仍按真实地址高亮', () => {
    // 与 admin-mcp 同样的登记形状，故意把 API 令牌菜单挂到用户栏目并认领模型页地址
    const plugins: WebPluginRegistration[] = [
      ...webPlugins,
      // 插件页面地址与文案键在去掉 admin-mcp 的生成项目里不存在，按测试数据断言类型
      {
        id: 'conflict-fixture',
        entry: {
          adminNav: [
            {
              section: 'users',
              to: '/admin/api-tokens',
              label: 'admin_mcp_title',
              matches: ['/admin/models', '/admin/confirm'],
            },
          ],
        },
      } as unknown as WebPluginRegistration,
    ]
    const problems = adminMatchProblems({
      core: coreAdminAddresses(),
      nav: adminSectionInputs(plugins).nav,
    })
    // 「/admin/confirm」只在启用 admin-mcp 时与它的菜单冲突
    const withAdminMcp = webPlugins.some(({ id }) => id === 'admin-mcp')
    expect(problems).toHaveLength(withAdminMcp ? 2 : 1)
    expect(problems[0]).toContain('插件 conflict-fixture 的后台菜单 /admin/api-tokens')
    expect(problems[0]).toContain('matches「/admin/models」与核心后台地址 /admin/models冲突')
    if (withAdminMcp) expect(problems[1]).toMatch(/「\/admin\/confirm」与插件 admin-mcp/)
  })
})
