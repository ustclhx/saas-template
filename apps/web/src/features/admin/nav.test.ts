import { describe, expect, it } from 'vitest'
import { type AdminNavSection, findAdminSection } from './nav.ts'

const sections: AdminNavSection[] = [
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
]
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
})
