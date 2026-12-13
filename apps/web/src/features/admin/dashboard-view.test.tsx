import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { m } from '../../paraglide-admin/messages.js'
import { baseLocale, overwriteGetLocale } from '../../paraglide-admin/runtime.js'
import type { AdminDashboard, AdminDashboardBySite } from './dashboard.server.ts'
import { siteDashboard } from './dashboard-sites.ts'
import { AdminDashboardView } from './dashboard-view.tsx'

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useRouter: () => ({}),
  Link: 'a',
}))
vi.mock('./dashboard.functions.ts', () => ({}))
vi.mock('../../server/template-config.ts', async (original) => {
  const { templateConfig } = await original<typeof import('../../server/template-config.ts')>()
  return {
    templateConfig: {
      ...templateConfig,
      get sites() {
        return config.sites
      },
    },
  }
})

const sites = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map((id) => ({
  id,
  name: id,
  names: { zh: id.toUpperCase() },
  host: id,
  hosts: [id],
}))
const config = { sites: Object.fromEntries(sites.slice(0, 3).map((site) => [site.id, site])) }
const dataThrough = '2026-12-10T00:00:00.000Z'
const zero = { value: 0, previous: 0, delta: null, spark: [0] }
const dashboard: AdminDashboard = {
  range: 7,
  bucket: 'day',
  from: '2026-12-03',
  to: '2026-12-09',
  firstMetricDay: '2026-12-03',
  dataThrough,
  kpis: {
    registrations: zero,
    revenue: { value: {}, previous: {}, delta: {}, spark: {} },
    payingUsers: zero,
    paidConversion: { ...zero, value: null },
    creditsConsumed: zero,
  },
  series: [
    {
      start: '2026-12-09',
      end: '2026-12-09',
      days: 1,
      partial: false,
      registrations: 0,
      revenueOneTime: {},
      revenueSubscription: {},
      refunds: {},
      refundsOneTime: {},
      refundsSubscription: {},
      creditsConsumed: 0,
      creditsGranted: 0,
      generationsSucceeded: 0,
      generationsFailed: 0,
    },
  ],
  funnel: { registered: 0, activated: null, paid: null },
  retention: [],
  mrr: {},
  overage: { total: 0, byModel: {} },
}
const pending = {
  id: 'refunds',
  label: m.admin_pending_refunds(),
  to: '/admin/billing/refunds',
  count: 3,
}
const batch: AdminDashboardBySite = {
  siteScopeVersion: 1,
  multiSite: true,
  dataThrough,
  deploymentDashboard: dashboard,
  sites: sites.slice(0, 3).map((site) => ({
    ...site,
    dashboard: site.id === 'beta' ? null : dashboard,
    dataThrough: site.id === 'gamma' ? null : dataThrough,
    pending: [{ ...pending, count: site.id === 'gamma' ? null : 1 }],
  })),
  unassignedHistory: true,
  partialCoverage: true,
  laggingSites: ['gamma', 'beta', 'gamma'],
  deploymentPending: [],
  unassignedPending: [pending],
}
const select = (data: AdminDashboardBySite | undefined | null, id: string, locale = 'en') =>
  siteDashboard(data, id, locale, config)

describe('分站概况', () => {
  it('请求中和失败与汇总中分开，切到缺载荷或缺截止日的站点都清除指标', () => {
    expect(select(undefined, 'alpha').kind).toBe('loading')
    expect(select(null, 'alpha').kind).toBe('error')
    expect(select(batch, 'alpha')).toMatchObject({
      kind: 'ready',
      dashboard,
      sites: '',
      pending: [{ count: 1 }],
    })
    for (const site of ['beta', 'gamma']) {
      const result = select(batch, site)
      expect(result).toMatchObject({ kind: 'processing', site })
      expect(result).not.toHaveProperty('dashboard')
    }
  })
  it('有效合计保留真实零值，按配置顺序合并滞后和缺汇总站点，未知待处理不计为零', () => {
    const total = {
      ...dashboard,
      kpis: { ...dashboard.kpis, registrations: { ...zero, value: 42 } },
    }
    const data = { ...batch, deploymentDashboard: total, laggingSites: ['gamma', 'gamma'] }
    expect(select(data, 'all')).toMatchObject({
      kind: 'ready',
      dashboard: total,
      sites: 'beta and gamma',
      pending: [{ count: null }],
    })
    expect(select({ ...batch, deploymentDashboard: null }, 'all', 'zh')).toMatchObject({
      kind: 'processing',
      site: null,
      sites: 'BETA 和 GAMMA',
    })
    expect(select({ ...batch, dataThrough: null }, 'all').kind).toBe('processing')
  })
})

function render(selected: string | null, data: AdminDashboardBySite | undefined | null) {
  return renderToStaticMarkup(
    <AdminDashboardView
      dashboard={selected ? null : dashboard}
      range={7}
      pending={[pending]}
      onRangeChange={() => {}}
      {...(selected && { scope: { selected, batch: data, onChange: () => {} } })}
    />,
  )
}

function setSiteNames(locale: 'en' | 'zh', names: readonly string[]) {
  const original = config.sites
  onTestFinished(() => {
    config.sites = original
    overwriteGetLocale(() => baseLocale)
  })
  overwriteGetLocale(() => locale)
  config.sites = Object.fromEntries(
    sites.slice(0, names.length).map((site, i) => {
      const name = names[i] ?? site.name
      return [site.id, { ...site, name, names: { zh: name } }]
    }),
  )
}

describe('概况页面', () => {
  it.each([
    ['zh', ['Ganjiday', 'Arcanumber'], 'Ganjiday 和 Arcanumber '],
    ['zh', ['干支日', 'Arcanumber'], '干支日和 Arcanumber '],
    ['zh', ['Alpha', '干支日', 'Beta'], 'Alpha、干支日和 Beta '],
    ['zh', ['干支日', '星图'], '干支日和星图'],
    ['en', ['站点1', 'Beta'], '站点1 and Beta'],
  ] as const)('%s 界面按站名与中文的交界留空格：%s', (locale, names, expected) => {
    setSiteNames(locale, names)
    const data = { ...batch, laggingSites: Object.keys(config.sites) }
    const message = m.admin_dashboard_lagging_sites({ sites: expected })
    expect(render('all', data)).toContain(message)
    expect(render('all', { ...data, deploymentDashboard: null })).toContain(message)
  })
  it('中文单站汇总提示在数字站名后留空格', () => {
    setSiteNames('zh', ['Alpha', '站点1'])
    const waiting = render('beta', batch)
    expect(waiting).toContain(m.admin_dashboard_site_pending({ site: '站点 1 ' }))
    expect(waiting).toContain('>站点 1<')
  })
  it('合并路由搜索参数时清除非法站点和时间范围，保留已配置站点与全部站点', async () => {
    const { Route } = await import('../../routes/admin/index.tsx')
    const validate = Route.options.validateSearch
    if (typeof validate !== 'function') throw new Error('概况路由缺少搜索参数校验')
    const invalid = { site: 'unknown', range: 999 }
    expect({ ...invalid, ...validate(invalid) }).toStrictEqual({
      site: undefined,
      range: undefined,
    })
    for (const site of ['beta', 'all']) {
      expect(validate({ site, range: '7' })).toEqual({ site, range: 7 })
    }
  })
  it('单站无站点选择，三站分段，五站下拉', () => {
    const single = render(null, null)
    expect(single).not.toContain(m.admin_site_filter())
    expect(single).not.toContain(m.admin_dashboard_all_sites_pending())
    expect(single).toContain('<p class="text-muted-foreground text-caption">')
    const tabs = render('alpha', batch)
    expect(tabs).toContain(`role="group" aria-label="${m.admin_site_filter()}"`)
    expect(tabs).toContain(m.admin_all_sites())
    const original = config.sites
    try {
      config.sites = Object.fromEntries(sites.map((site) => [site.id, site]))
      const select = render('alpha', batch)
      expect(select).toContain('role="combobox"')
      expect(select).toContain(`aria-label="${m.admin_site_filter()}"`)
    } finally {
      config.sites = original
    }
  })
  it('已有汇总但无活动时显示零和图表空提示，历史说明只在适用时出现', () => {
    const html = render('alpha', batch)
    expect(html).toContain('class="sc-kpi-value">0')
    expect(html).toContain(m.admin_dashboard_registrations_empty())
    expect(html).toContain(m.admin_dashboard_unassigned_history())
    expect(render('all', { ...batch, unassignedHistory: false })).not.toContain(
      m.admin_dashboard_unassigned_history(),
    )
    const waiting = render('beta', batch)
    expect(waiting).toContain(m.admin_dashboard_site_pending({ site: 'beta' }))
    expect(waiting).not.toContain('data-slot="kpi-card"')
    expect(waiting).not.toContain(m.admin_dashboard_unassigned_history())
  })
  it('加载只播报一次，批量失败后保留独立待处理与重试按钮', () => {
    expect(render('alpha', undefined).match(/role="status"/g)).toHaveLength(1)
    const html = render('alpha', null)
    expect(html).toContain(m.admin_dashboard_overview_error())
    expect(html).toContain(m.admin_dashboard_retry())
    expect(html).toContain(m.admin_pending_refunds())
  })
  it('分站失败才标注全站待处理，恢复后撤下并改回各站自己的计数', () => {
    const label = m.admin_dashboard_all_sites_pending()
    const twoSites = {
      ...batch,
      sites: batch.sites.slice(0, 2).map((site, index) => ({
        ...site,
        pending: [{ ...pending, count: index + 1 }],
      })),
      unassignedPending: [],
    }
    const failed = render('alpha', null)
    expect(failed).toContain(`<h3 class="font-medium text-body">${label}</h3>`)
    expect(failed).toContain('sc-pending-count-active">3</span>')
    expect(render('all', null)).not.toContain(label)
    for (const site of twoSites.sites) {
      const restored = render(site.id, twoSites)
      expect(restored).not.toContain(label)
      expect(restored).toContain(`sc-pending-count-active">${site.pending[0]?.count}</span>`)
    }
  })
})
