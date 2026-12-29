import { INDEXNOW_KEY_RULE, indexNowKey } from '../../../packages/config/src/indexnow.ts'
import { submitIndexNow } from '../../production/submit-indexnow.mjs'
import { notApplicable, STATUS } from '../lib/steps.mjs'

/**
 * add-growth-autoprovision 任务 4.5（design 决策 9）：新站上线当天手动补一次 IndexNow 提交。
 * 复用 scripts/production/submit-indexnow.mjs 的 submitIndexNow，对每个生产访问域名执行一次。
 * INDEXNOW_KEY 只从环境变量读取（不新增钥匙串条目），未设置时「不适用」；计划模式只列出将提交的站点。
 * 提交失败只告警（结果仍为 done，summary 写告警），与生产发布流水线的现有行为一致。
 */
export const indexnowStep = {
  id: 'indexnow',
  label: 'IndexNow 提交',
  scope: 'production',
  async run(ctx) {
    if (!ctx.env.INDEXNOW_KEY?.trim()) return notApplicable('未设置环境变量 INDEXNOW_KEY')
    const key = indexNowKey(ctx.env)
    if (!key) return notApplicable(INDEXNOW_KEY_RULE.zh)
    ctx.redact.add(key)
    const hosts = ctx.targets.environments.production?.hosts ?? []
    if (hosts.length === 0) return notApplicable('没有生产访问域名')
    const sites = hosts.map((host) => `https://${host}`)
    if (!ctx.options.apply)
      return {
        status: STATUS.planned,
        summary: `将提交 ${sites.length} 个站点的站点地图地址`,
        actions: sites.map((site) => `向 IndexNow 提交 ${site} 站点地图中的地址`),
      }
    const submit = ctx.submitIndexNow ?? submitIndexNow
    const outcomes = []
    for (const site of sites) {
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
