import { indexNowKey } from '../../../packages/config/src/indexnow.ts'
import { submitIndexNow } from '../../production/submit-indexnow.mjs'
import { notApplicable, STATUS } from '../lib/steps.mjs'

/**
 * add-growth-autoprovision 任务 4.5（design 决策 9）：新站上线当天手动补一次 IndexNow 提交。
 * 复用 scripts/production/submit-indexnow.mjs 的 submitIndexNow，对每个生产访问域名执行一次。
 * INDEXNOW_KEY 与多站点的 INDEXNOW_KEYS 只从环境变量读取（不新增钥匙串条目），未设置时「不适用」；
 * 某个域名没有可用密钥时只跳过它并告警。计划模式只列出将提交的站点。
 * 提交失败只告警（结果仍为 done，summary 写告警），与生产发布流水线的现有行为一致。
 */
export const indexnowStep = {
  id: 'indexnow',
  label: 'IndexNow 提交',
  scope: 'production',
  async run(ctx) {
    if (!ctx.env.INDEXNOW_KEY?.trim() && !ctx.env.INDEXNOW_KEYS?.trim())
      return notApplicable('未设置环境变量 INDEXNOW_KEY')
    const hosts = ctx.targets.environments.production?.hosts ?? []
    if (hosts.length === 0) return notApplicable('没有生产访问域名')
    const sites = hosts.map((host) => ({
      site: `https://${host}`,
      key: indexNowKey(ctx.env, host),
    }))
    for (const { key } of sites) if (key) ctx.redact.add(key)
    const noKey = (site) =>
      `告警：${site} 没有可用密钥，未提交（检查 INDEXNOW_KEY 是否为 8–128 位字母、数字或连字符，INDEXNOW_KEYS 是否为 host=key,host=key）`
    if (!ctx.options.apply)
      return {
        status: STATUS.planned,
        summary: `将提交 ${sites.filter(({ key }) => key).length} 个站点的站点地图地址`,
        actions: sites.map(({ site, key }) =>
          key ? `向 IndexNow 提交 ${site} 站点地图中的地址` : noKey(site),
        ),
      }
    const submit = ctx.submitIndexNow ?? submitIndexNow
    const outcomes = []
    for (const { site, key } of sites) {
      if (!key) {
        outcomes.push(noKey(site))
        continue
      }
      const lines = []
      const result = await submit({
        baseUrl: site,
        key,
        fetchImpl: ctx.fetch,
        write: (line) => lines.push(line),
      })
      outcomes.push(
        result.status === 'submitted'
          ? `${site} 已提交 ${result.count} 个地址`
          : `告警：${site} 提交失败（${lines.map((line) => line.replace(/^warning: indexnow failed: /, '')).join('；') || result.status}）`,
      )
    }
    return {
      status: STATUS.done,
      summary: ctx.redact.apply(outcomes.join('；')),
      actions: outcomes.map((line) => ctx.redact.apply(line)),
    }
  },
}
