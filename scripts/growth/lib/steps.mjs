/**
 * add-growth-autoprovision 决策 2：步骤注册表、依赖与运行器。
 *
 * 每一步返回 { status, summary, actions?, missing?, manifest? }：
 * - status 为五种结果之一（ok / planned / done / blocked / failed），或「不适用」n/a（不计入退出码）。
 * - actions：计划或已执行的动作（一行一条）；missing：缺少的凭据或配置及取得方法。
 * - manifest：写入清单的标识，按环境分组，例如 { production: { adminMcp: {...} } }。
 *
 * scope 为 'env' 的步骤对每个选中的环境各运行一次；'production' 的步骤只作用于生产，
 * 未选中 production 时记为不适用；'summary' 只有 manifest，最后运行并读取前面的结果。
 * deps 为硬依赖：被依赖的步骤 blocked / failed 时，本步骤直接记为 blocked 并说明原因。
 * uses 为软依赖：只保证先运行，结果放在 ctx.results 中，由步骤自己判断（例如已验证的站点不需要 DNS 凭据）。
 */

export const STATUS = {
  ok: 'ok',
  planned: 'planned',
  done: 'done',
  blocked: 'blocked',
  failed: 'failed',
  na: 'n/a',
}

export const STATUS_LABELS = {
  ok: '已就绪',
  planned: '待执行',
  done: '已执行',
  blocked: '阻塞',
  failed: '失败',
  'n/a': '不适用',
}

/** 合并多个环境结果时取最严重的一个。 */
const SEVERITY = ['n/a', 'ok', 'done', 'planned', 'blocked', 'failed']

export function worstStatus(statuses) {
  return statuses.reduce(
    (worst, status) => (SEVERITY.indexOf(status) > SEVERITY.indexOf(worst) ? status : worst),
    STATUS.na,
  )
}

export const notApplicable = (summary) => ({ status: STATUS.na, summary })

export class ArgumentError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ArgumentError'
  }
}

/**
 * 计算要运行的步骤：--only 时加上其依赖（deps 与 uses，传递闭包），--skip 时去掉；
 * manifest 总会运行，除非被显式跳过。返回按注册表顺序排列的 id。
 */
export function selectSteps(registry, { only, skip } = {}) {
  const byId = new Map(registry.map((step) => [step.id, step]))
  const publicIds = registry.filter((step) => !step.internal).map((step) => step.id)
  for (const id of [...(only ?? []), ...(skip ?? [])])
    if (!byId.has(id) || byId.get(id).internal)
      throw new ArgumentError(`未知步骤 ${id}（可选：${publicIds.join('、')}）`)
  const wanted = new Set()
  const add = (id) => {
    if (wanted.has(id)) return
    wanted.add(id)
    const step = byId.get(id)
    for (const dep of [...(step.deps ?? []), ...(step.uses ?? [])]) add(dep)
  }
  if (only?.length) {
    for (const id of only) add(id)
    if (!skip?.includes('manifest') && byId.has('manifest')) add('manifest')
  } else {
    for (const step of registry) if (!skip?.includes(step.id)) add(step.id)
  }
  // 显式跳过的步骤不会因为别的步骤依赖它而被拉回；依赖它的步骤会因依赖缺失而阻塞
  for (const id of skip ?? []) wanted.delete(id)
  return registry.filter((step) => wanted.has(step.id)).map((step) => step.id)
}

function errorResult(error, redact) {
  const message = error instanceof Error ? error.message : String(error)
  return { status: STATUS.failed, summary: redact ? redact.apply(message) : message }
}

async function runOnce(step, ctx, environment) {
  try {
    const result = await step.run(ctx, environment)
    if (!result || !Object.values(STATUS).includes(result.status))
      return { status: STATUS.failed, summary: `步骤 ${step.id} 返回了无效状态` }
    return result
  } catch (error) {
    return errorResult(error, ctx.redact)
  }
}

/**
 * 按注册表顺序运行选中的步骤。
 * @returns {Promise<Map<string, object>>} id → { id, label, status, summary, envs?, actions, missing, manifest }
 */
export async function runSteps(registry, selected, ctx) {
  const results = new Map()
  ctx.results = results
  const skipped = new Set(registry.map((step) => step.id).filter((id) => !selected.includes(id)))
  for (const step of registry) {
    if (!selected.includes(step.id)) continue
    const label = step.label ?? step.id
    const unmet = (step.deps ?? []).flatMap((dep) => {
      if (skipped.has(dep)) return [`依赖的步骤 ${dep} 已被跳过`]
      const result = results.get(dep)
      if (result && (result.status === STATUS.blocked || result.status === STATUS.failed))
        return [`依赖的步骤 ${dep} 未就绪（${STATUS_LABELS[result.status]}：${result.summary}）`]
      return []
    })
    if (unmet.length > 0) {
      results.set(step.id, {
        id: step.id,
        label,
        status: STATUS.blocked,
        summary: unmet.join('；'),
        actions: [],
        missing: [],
      })
      continue
    }
    if (step.scope === 'env') {
      const envs = {}
      for (const environment of ctx.environments)
        envs[environment] = await runOnce(step, ctx, environment)
      const statuses = Object.values(envs).map((result) => result.status)
      results.set(step.id, {
        id: step.id,
        label,
        status: worstStatus(statuses),
        summary: Object.entries(envs)
          .map(([environment, result]) => `${environment}：${result.summary}`)
          .join('；'),
        envs,
        actions: Object.entries(envs).flatMap(([environment, result]) =>
          (result.actions ?? []).map((action) => `[${environment}] ${action}`),
        ),
        missing: Object.values(envs).flatMap((result) => result.missing ?? []),
        manifest: Object.fromEntries(
          Object.entries(envs)
            .filter(([, result]) => result.manifest)
            .map(([environment, result]) => [environment, result.manifest]),
        ),
      })
      continue
    }
    const result =
      step.scope === 'production' && !ctx.environments.includes('production')
        ? notApplicable('只作用于 production')
        : await runOnce(step, ctx, step.scope === 'production' ? 'production' : undefined)
    results.set(step.id, {
      id: step.id,
      label,
      actions: [],
      missing: [],
      ...result,
      ...(result.manifest && step.scope === 'production'
        ? { manifest: { production: result.manifest } }
        : {}),
    })
  }
  // 内部步骤（如 cloudflare-dns）的结果带上标记：照常显示原因，但不计入退出码与汇总；
  // 真正依赖它的步骤（例如需要写 DNS 的 gsc / bing 域名）会自己报 blocked，退出码由它们体现
  for (const step of registry)
    if (step.internal && results.has(step.id)) results.get(step.id).internal = true
  return results
}

/** 计入退出码与结果汇总的结果：不含内部步骤。 */
export const countedResults = (results) =>
  [...results.values()].filter((result) => !result.internal)

/**
 * 退出码（决策 2）：0 没有 failed 也没有 blocked；1 有 failed；3 只有 blocked。参数错误（2）由入口处理。
 * 内部步骤的 blocked / failed 不直接计入。
 */
export function exitCodeFor(results) {
  const statuses = countedResults(results).map((result) => result.status)
  if (statuses.includes(STATUS.failed)) return 1
  if (statuses.includes(STATUS.blocked)) return 3
  return 0
}
