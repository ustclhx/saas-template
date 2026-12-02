import { runCommand } from '../lib/exec.mjs'
import { notApplicable, STATUS } from '../lib/steps.mjs'

/**
 * add-growth-autoprovision 决策 5：经 SSH 在 stats 服务器上执行 `bin/plausible rpc`，
 * 确保每个环境登记的 site 存在、事件目标与自定义属性齐全。只增不删，已有 site 的时区不改。
 *
 * - 表达式是两套固定模板：只读（计划模式与执行前的核对，只查询）和写入（--apply 且有缺项时）。
 * - 参数一律以 base64 JSON 传给 `Jason.decode!(Base.decode64!(...))`：base64 字符集不含引号、`#{` 与 shell 元字符，
 *   远端 shell 与 Elixir 都不会把参数当代码；属主邮箱只出现在 base64 中，且只在需要建站时传。
 * - 表达式用 `IO.puts(Jason.encode!(...))` 输出一行 JSON（2026-12-02 实测能回到本机标准输出）。
 * - 失败（SSH 不通、rpc 退出码非 0、输出不是 JSON）报 failed，并给出实例后台的手工清单（docs/analytics.md §4）。
 *   只保留退出码，不回显远端输出（可能含堆栈与参数）。
 */

export const OWNER_KEYCHAIN = 'growth-plausible-owner-email'
export const OWNER_ENV = 'GROWTH_PLAUSIBLE_OWNER_EMAIL'
export const DEFAULT_SSH = 'plausible-ecs'
export const DEFAULT_DIR = '/opt/plausible/deploy'
/** compose 服务名与容器内路径（2026-12-02 在 plausible-ecs 上核对，镜像 community-edition:v3.2.1）。 */
const SERVICE = 'plausible'
const BIN = '/app/bin/plausible'

const PAYLOAD = 'p = Jason.decode!(Base.decode64!(\\"__PAYLOAD__\\"))'

/** 只读：只调用 get_by_domain、Goals.for_site 与读 allowed_event_props。 */
export const READ_EXPRESSION = [
  PAYLOAD,
  'r = Enum.map(p[\\"sites\\"], fn d -> s = Plausible.Sites.get_by_domain(d); if s, do: %{domain: d, existed: true, goals: Enum.map(Plausible.Goals.for_site(s), fn g -> g.event_name end), props: s.allowed_event_props || []}, else: %{domain: d, existed: false} end)',
  'IO.puts(Jason.encode!(%{sites: r}))',
].join('; ')

/**
 * 写入：缺 site 时以属主账号新建（Sites.create 本身不幂等，先 get_by_domain），
 * 只为缺少的目标调用 Goals.find_or_create（upsert），只为缺少的属性调用 Props.allow（与现有列表合并）。
 * 任一调用返回非 {:ok, _} 时匹配失败抛异常，rpc 以非 0 退出；已完成的部分可重复执行。
 */
export const WRITE_EXPRESSION = [
  PAYLOAD,
  'o = if p[\\"owner\\"], do: Plausible.Repo.get_by(Plausible.Auth.User, email: p[\\"owner\\"]), else: nil',
  'r = Enum.map(p[\\"sites\\"], fn d -> s0 = Plausible.Sites.get_by_domain(d); {s, c, e} = cond do s0 -> {s0, false, nil}; is_nil(o) -> {nil, false, \\"owner_not_found\\"}; true -> {:ok, %{site: x}} = Plausible.Sites.create(o, %{\\"domain\\" => d, \\"timezone\\" => p[\\"timezone\\"]}); {x, true, nil} end; if s do gb = Enum.map(Plausible.Goals.for_site(s), fn g -> g.event_name end); ga = Enum.reject(p[\\"goals\\"], fn g -> Enum.member?(gb, g) end); Enum.each(ga, fn g -> {:ok, _} = Plausible.Goals.find_or_create(s, %{\\"goal_type\\" => \\"event\\", \\"event_name\\" => g}) end); pb = s.allowed_event_props || []; pa = Enum.reject(p[\\"props\\"], fn k -> Enum.member?(pb, k) end); if pa != [], do: ({:ok, _} = Plausible.Props.allow(s, pa)); %{domain: d, existed: not c, created: c, goals_added: ga, props_added: pa} else %{domain: d, existed: false, created: false, error: e} end end)',
  'IO.puts(Jason.encode!(%{sites: r}))',
].join('; ')

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
/** 可选的 user@ 加 host，两段都以字母或数字开头（不能以 - 开头被 ssh 当成选项）。 */
const SAFE_HOST = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/
const SAFE_DIR = /^\/[A-Za-z0-9._/-]*$/

export const encodePayload = (payload) =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')

/** 远端命令：参数只以 base64 嵌入固定表达式；表达式在远端 shell 的双引号中，自身不含 `$`、反引号与反斜杠（`\"` 除外）。 */
export function remoteCommand(expression, payload, dir) {
  const encoded = encodePayload(payload)
  if (!BASE64.test(encoded)) throw new Error('参数编码异常')
  return `cd ${dir} && docker compose exec -T ${SERVICE} ${BIN} rpc "${expression.replace('__PAYLOAD__', encoded)}"`
}

/** SSH 别名与 compose 目录来自环境变量，先校验，避免被当成 ssh 选项或拼进 shell。 */
export function sshSettings(env = {}) {
  const host = env.GROWTH_PLAUSIBLE_SSH || DEFAULT_SSH
  const dir = env.GROWTH_PLAUSIBLE_DIR || DEFAULT_DIR
  const problems = []
  if (!SAFE_HOST.test(host))
    problems.push(
      'GROWTH_PLAUSIBLE_SSH 只能是 [user@]host，两段都以字母或数字开头，只含字母、数字和 . _ -',
    )
  if (!SAFE_DIR.test(dir))
    problems.push('GROWTH_PLAUSIBLE_DIR 必须是只含字母、数字和 . _ / - 的绝对路径')
  return { host, dir, problems }
}

/** 写入阶段失败时的提示：表达式逐个 site 执行，失败前的改动已经生效。 */
export const PARTIAL_HINT = '部分改动可能已生效，请再以计划模式运行核对'

export class PlausibleRpcError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PlausibleRpcError'
  }
}

/** 取输出中最后一行 JSON；rpc 之前可能有远端的警告行。 */
function parseOutput(stdout) {
  const line = stdout
    .split('\n')
    .map((item) => item.trim())
    .filter((item) => item.startsWith('{'))
    .at(-1)
  let parsed
  try {
    parsed = line ? JSON.parse(line) : undefined
  } catch {
    parsed = undefined
  }
  if (!parsed || !Array.isArray(parsed.sites))
    throw new PlausibleRpcError('rpc 输出不是预期的 JSON')
  return parsed.sites
}

async function callRpc(ctx, settings, expression, payload) {
  const exec = ctx.exec ?? runCommand
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=15',
    // 选项到此为止：host 即使被改成以 - 开头也不会被当成 ssh 选项（SAFE_HOST 已先拦一次）
    '--',
    settings.host,
    remoteCommand(expression, payload, settings.dir),
  ]
  const result = await exec('ssh', args, { input: '' })
  // 只报退出码：远端输出可能含堆栈与参数原文
  if (result.code === 255)
    throw new PlausibleRpcError(`SSH 连接 ${settings.host} 失败（退出码 255）`)
  if (result.code === 127) throw new PlausibleRpcError('无法运行 ssh（退出码 127）')
  if (result.code !== 0) throw new PlausibleRpcError(`rpc 报错（退出码 ${result.code}）`)
  return parseOutput(result.stdout)
}

/** 环境中登记的 site：PLAUSIBLE_DOMAIN 与 PLAUSIBLE_SITES 的值，去重。 */
export function environmentSites(target) {
  const plausible = target?.plausible ?? {}
  return [...new Set([plausible.domain, ...Object.values(plausible.sites ?? {})].filter(Boolean))]
}

/** 清单：多站取映射（访问域名 → site），兜底 site 与单站时以访问域名（取不到时以 site 自身）为键。 */
function manifestFor(target) {
  const { host, domain, sites = {} } = target.plausible
  const map = { ...sites }
  if (domain && !Object.values(map).includes(domain)) {
    const key =
      Object.keys(sites).length === 0 && target.hosts?.length === 1 ? target.hosts[0] : domain
    map[key] = domain
  }
  return { plausible: { host: host || null, sites: map } }
}

/** 实例后台的手工清单（docs/analytics.md §4）。 */
function manualActions(sites, goals, props) {
  return [
    `在 Plausible 后台手工完成（docs/analytics.md §4）：确保 site ${sites.join('、')} 存在`,
    `为每个 site 添加事件目标：${goals.join('、')}`,
    `在每个 site 的 Site settings 启用自定义属性：${props.join('、')}`,
  ]
}

function gapsOf(site, goals, props) {
  if (!site.existed) return { missingSite: true, goals, props }
  const haveGoals = new Set(site.goals ?? [])
  const haveProps = new Set(site.props ?? [])
  return {
    missingSite: false,
    goals: goals.filter((goal) => !haveGoals.has(goal)),
    props: props.filter((prop) => !haveProps.has(prop)),
  }
}

function describeGap(domain, gap) {
  const parts = []
  if (gap.missingSite) parts.push('新建 site')
  if (gap.goals.length) parts.push(`添加目标 ${gap.goals.join('、')}`)
  if (gap.props.length) parts.push(`启用属性 ${gap.props.join('、')}`)
  return `${domain}：${parts.join('；')}`
}

export const plausibleStep = {
  id: 'plausible',
  label: 'Plausible 站点、目标与属性',
  scope: 'env',
  async run(ctx, environment) {
    const tool =
      ctx.targets.analytics?.tool ?? (ctx.targets.analytics?.enabled ? 'plausible' : false)
    if (tool !== 'plausible')
      return notApplicable(
        `features.analytics 为 ${tool === false ? 'false' : tool}，不使用 Plausible`,
      )
    const target = ctx.targets.environments[environment]
    const sites = environmentSites(target)
    if (sites.length === 0)
      return notApplicable('该环境没有配置 PLAUSIBLE_DOMAIN / PLAUSIBLE_SITES')
    const goals = ctx.targets.analytics.goals
    const props = ctx.targets.analytics.props
    const manual = manualActions(sites, goals, props)

    const settings = sshSettings(ctx.env)
    if (settings.problems.length > 0)
      return {
        status: STATUS.blocked,
        summary: 'SSH 参数无效',
        missing: settings.problems.map((how) => ({
          item: 'GROWTH_PLAUSIBLE_SSH / GROWTH_PLAUSIBLE_DIR',
          how,
        })),
      }

    let current
    try {
      current = await callRpc(ctx, settings, READ_EXPRESSION, { sites })
    } catch (error) {
      if (!(error instanceof PlausibleRpcError)) throw error
      return { status: STATUS.failed, summary: error.message, actions: manual }
    }
    const byDomain = new Map(current.map((site) => [site.domain, site]))
    const gaps = sites.map((domain) => [
      domain,
      gapsOf(byDomain.get(domain) ?? { existed: false }, goals, props),
    ])
    const pending = gaps.filter(
      ([, gap]) => gap.missingSite || gap.goals.length > 0 || gap.props.length > 0,
    )
    const manifest = pending.some(([, gap]) => gap.missingSite) ? undefined : manifestFor(target)
    if (pending.length === 0)
      return {
        status: STATUS.ok,
        summary: `${sites.length} 个 site 的 ${goals.length} 个目标与 ${props.length} 个属性均已就绪`,
        manifest,
      }

    const actions = pending.map(([domain, gap]) => describeGap(domain, gap))
    const needsOwner = pending.some(([, gap]) => gap.missingSite)
    let owner
    if (needsOwner) {
      const read = await ctx.keychain.read(OWNER_KEYCHAIN, { envVar: OWNER_ENV })
      if (!read.ok)
        return {
          status: STATUS.blocked,
          summary: '新建 site 需要实例属主邮箱',
          actions,
          missing: [
            {
              item: OWNER_KEYCHAIN,
              how: `${read.message}。内容为 Plausible 实例属主账号的邮箱（个人信息，不进仓库）`,
            },
          ],
        }
      owner = read.value
      ctx.redact?.add(owner)
    }
    if (!ctx.options.apply)
      return {
        status: STATUS.planned,
        summary: `${pending.length} 个 site 有缺项`,
        actions,
        manifest,
      }

    let written
    try {
      written = await callRpc(ctx, settings, WRITE_EXPRESSION, {
        ...(owner ? { owner } : {}),
        timezone: ctx.options.timezone ?? 'Etc/UTC',
        sites: pending.map(([domain]) => domain),
        goals,
        props,
      })
    } catch (error) {
      if (!(error instanceof PlausibleRpcError)) throw error
      // 写入表达式逐个 site 执行，中途抛异常时前面的改动已经生效
      return {
        status: STATUS.failed,
        summary: `${error.message}；${PARTIAL_HINT}`,
        actions: [...actions, ...manual],
      }
    }
    const requested = pending.map(([domain]) => domain)
    const byResult = new Map(written.map((site) => [site?.domain, site]))
    const done = []
    const errors = []
    // 远端结果必须逐个对上请求的 site：缺一个、多一个或带 error 都不能报 done
    for (const domain of requested) {
      const site = byResult.get(domain)
      if (!site) {
        errors.push(`${domain}：rpc 结果中没有这个 site`)
        continue
      }
      if (site.error) {
        errors.push(
          site.error === 'owner_not_found'
            ? `${domain}：实例中找不到属主账号（核对 ${OWNER_KEYCHAIN}）`
            : `${domain}：${site.error}`,
        )
        continue
      }
      const parts = []
      if (site.created) parts.push('已新建 site')
      if (site.goals_added?.length) parts.push(`已添加目标 ${site.goals_added.join('、')}`)
      if (site.props_added?.length) parts.push(`已启用属性 ${site.props_added.join('、')}`)
      done.push(`${domain}：${parts.join('；') || '无变化'}`)
    }
    const unexpected = written.filter((site) => !requested.includes(site?.domain))
    if (unexpected.length > 0 || written.length !== requested.length)
      errors.push(`rpc 结果有 ${written.length} 个 site，与请求的 ${requested.length} 个不一致`)
    if (errors.length > 0)
      return {
        status: STATUS.failed,
        summary: `${errors.join('；')}；${PARTIAL_HINT}`,
        actions: [...done, ...manual],
      }
    return {
      status: STATUS.done,
      summary: `已补齐 ${requested.length} 个 site`,
      actions: done,
      manifest: manifestFor(target),
    }
  },
}
