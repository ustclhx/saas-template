import { configuredSiteIds, siteDisplayName, type TemplateConfig } from '@saas/config'
import type { AdminDashboardBySite, AdminPendingItem } from './dashboard.server.ts'

// 名单里的「和」与句子里的「的」都可能紧贴站名，拼接后只在汉字与拉丁字母或数字之间补空格。
export function spaceSiteText(text: string, locale: string) {
  if (!locale.startsWith('zh')) return text
  return text
    .replace(/(\p{Script=Han})([\p{Script=Latin}\d])/gu, '$1 $2')
    .replace(/([\p{Script=Latin}\d])(\p{Script=Han})/gu, '$1 $2')
}

// 只有按站拆开的待处理计数可以相加。部署项只出现一次，任一分项读不到就保留未知。
export function allSitePending(batch: AdminDashboardBySite) {
  const totals = new Map<string, AdminPendingItem>()
  for (const items of [...batch.sites.map((site) => site.pending), batch.unassignedPending]) {
    for (const item of items) {
      const previous = totals.get(item.id)?.count
      const count = previous === null || item.count === null ? null : (previous ?? 0) + item.count
      totals.set(item.id, { ...item, count })
    }
  }
  return [...totals.values(), ...batch.deploymentPending]
}

export function siteDashboard(
  batch: AdminDashboardBySite | null | undefined,
  selected: string,
  locale: string,
  config: Pick<TemplateConfig, 'sites'>,
) {
  if (batch === undefined) return { kind: 'loading' } as const
  if (batch === null) return { kind: 'error' } as const
  const all = selected === 'all'
  const site = batch.sites.find(({ id }) => id === selected)
  const dashboard = all ? batch.deploymentDashboard : site?.dashboard
  const dataThrough = all ? batch.dataThrough : site?.dataThrough
  const pending = all ? allSitePending(batch) : (site?.pending ?? null)
  const name = (id: string) => siteDisplayName(config, id, locale)
  let sites = ''
  if (all) {
    const lagging = new Set(batch.laggingSites)
    for (const entry of batch.sites) {
      if (!entry.dashboard || !entry.dataThrough) lagging.add(entry.id)
    }
    const names = configuredSiteIds(config)
      .filter((id) => lagging.has(id))
      .map(name)
    sites = spaceSiteText(new Intl.ListFormat(locale).format(names), locale)
  }
  // 服务端没有单独的空周期标志。真实零值仍展示指标和各图表自己的空提示。
  if (!dashboard || !dataThrough) {
    return { kind: 'processing', pending, sites, site: all ? null : name(selected) } as const
  }
  return {
    kind: 'ready',
    dashboard,
    dataThrough,
    pending,
    sites,
    unassignedHistory: batch.unassignedHistory,
  } as const
}
