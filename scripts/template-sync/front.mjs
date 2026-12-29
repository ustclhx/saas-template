import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configuredRegion } from '../deploy/placement.mjs'
import {
  FRONT_CONFIG,
  LIMITER_CONFIG,
  MAIN_CONFIG,
  plainDomain,
} from '../deploy/release-target.mjs'
import { staticCollection } from '../plugins/static-config.mjs'
import { checkFrontWorker } from '../production/check-front-worker.mjs'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { git, gitRaw } from './git.mjs'
import { baseRef, identity, retainedDeletions, targetRef } from './merge.mjs'

/**
 * 首次同步到带前置 Worker 的模板（openspec add-front-worker 任务 3.5）。之后的同步走普通三方合并，不进这里。
 * 公开域名从主 Worker 的配置搬到前置的配置：两份都有会互相抢域名，两份都没有网站就打不开，
 * 逐文件合并看不出这层关系，所以在合并前把双方的文本先调整好。
 * 只搬一种写法：env.staging / env.production 的 routes 里每条都是 { pattern, custom_domain: true }。
 * 其他写法与核对不符的结果都在建同步分支之前停下，不改任何文件。
 */
export { FRONT_CONFIG, MAIN_CONFIG }

const JOBS_CONFIG = 'apps/jobs/wrangler.jsonc'
const OLD_GATE = 'apps/web/src/server/project-gate.ts'
const NEW_GATE = 'apps/web/src/front/project.ts'

const show = (project, rev, path) => {
  const result = gitRaw(project, ['show', `${rev}:${path}`])
  return result.status === 0 ? result.stdout : null
}

const find = (text, start, key) => {
  const { members } = staticCollection(text, start)
  const index = members.findIndex((member) => member.key === key)
  return index < 0 ? null : { ...members[index], previous: members[index - 1], first: members[0] }
}
/** 顶层（env 为空）或某个环境的起点；没有这个环境时为 undefined */
function scope(text, env) {
  const root = staticCollection(text).start
  if (!env) return root
  const envs = find(text, root, 'env')
  return envs ? find(text, envs.valueStart, env)?.valueStart : undefined
}
const member = (text, env, key) => {
  const start = scope(text, env)
  return start === undefined ? null : find(text, start, key)
}
const parsedValue = (text, item) => item && parseJsonc(text.slice(item.valueStart, item.end))

/** 一个成员连同紧贴在上方的 // 注释、同一行后面的注释；独占若干行时按整行取 */
function region(text, item) {
  const lineStart = text.lastIndexOf('\n', item.start) + 1
  const ownLine = !text.slice(lineStart, item.start).trim()
  let start = ownLine ? lineStart : item.start
  while (ownLine && start > 0) {
    const previous = text.lastIndexOf('\n', start - 2) + 1
    if (!text.slice(previous, start).trimStart().startsWith('//')) break
    start = previous
  }
  let end = (item.comma ?? item.end - 1) + 1
  const trailing = /^[ \t]*\/\/[^\n]*/.exec(text.slice(end))?.[0] ?? ''
  end += trailing.length
  if ((ownLine || trailing) && text[end] === '\n') end++
  return {
    start,
    end,
    /** 换到别处时用：逗号按所在位置重写；一律以换行结尾，行尾注释才不会吞掉后面的内容 */
    render: (comma) => `${text.slice(start, item.end)}${comma ? ',' : ''}${trailing}\n`,
  }
}

function removeMember(text, env, key) {
  const item = member(text, env, key)
  if (!item) return text
  const { start, end } = region(text, item)
  const result = text.slice(0, start) + text.slice(end)
  // 删的是最后一项时，前一项后面的逗号也去掉
  return item.comma === undefined && item.previous?.comma !== undefined
    ? result.slice(0, item.previous.comma) + result.slice(item.previous.comma + 1)
    : result
}

/** 用 source 里的同名成员（连注释）替换；target 没有时加在这一层第一项后面 */
function copyMember(text, source, env, key) {
  const from = region(source, member(source, env, key))
  const item = member(text, env, key)
  if (item) {
    const { start, end } = region(text, item)
    return text.slice(0, start) + from.render(item.comma !== undefined) + text.slice(end)
  }
  const first = staticCollection(text, scope(text, env)).members[0]
  const at = region(text, first).end
  if (first.comma !== undefined) return text.slice(0, at) + from.render(true) + text.slice(at)
  return `${text.slice(0, first.end)},${text.slice(first.end, at)}${from.render(false)}${text.slice(at)}`
}

const placeholder = (host) => host.endsWith('.invalid')
const domains = (section) => (section?.routes ?? []).map(({ pattern }) => pattern)
const scopes = (config) => [
  [undefined, config],
  ...Object.entries(config.env ?? {}).map(([env, section]) => [env, section]),
]
const labelOf = (env) => (env ? `env.${env}` : '顶层')

/** 不自动搬的写法，一次列全：每条写明哪一项、为什么、人工怎么改 */
function unsupported(config, front, target) {
  const problems = []
  for (const [env, section] of scopes(config)) {
    const add = (text) => problems.push(`${MAIN_CONFIG} ${labelOf(env)} ${text}`)
    if ('route' in section)
      add(
        '写了 route：只搬 routes。把它改写进 env.staging 或 env.production 的 routes，再删掉 route',
      )
    if (env && !front.env?.[env]) {
      add(
        '在模板的前置配置里没有对应的环境，它的域名没有地方搬。先把这个环境从配置里移走并提交，同步后照 production 的写法在两份配置里一起加回',
      )
      continue
    }
    const added = target.env?.[env]?.placement
    if (
      added &&
      !('placement' in section) &&
      configuredRegion(added) !== 'off' &&
      section.services?.some(({ binding }) => binding === 'AUTH_NEAR_DB')
    )
      add(
        `有 AUTH_NEAR_DB 绑定，没有写 placement：新模板会在这里补上数据库地区的占位值，两者不能并存。在当前配置的 env.${env} 写 "placement": { "mode": "off" }，保留现有服务绑定，提交后重跑`,
      )
    if (!('routes' in section)) continue
    if (!env)
      add('写了 routes：各环境会继承它，看不出归谁。移到 env.staging 或 env.production 的 routes')
    else if (!Array.isArray(section.routes) || !section.routes.every(plainDomain))
      add(
        '的 routes 有普通路由或多写的字段：前置只用自有域名，路径与通配规则搬过去含义会变。每条改成 { "pattern": "<主机名>", "custom_domain": true }，确认线上照常后再同步',
      )
  }
  for (const env of Object.keys(front.env ?? {}))
    if (!config.env?.[env])
      problems.push(
        `${MAIN_CONFIG} 没有 env.${env}，模板的两份配置都有：项目不带预发时，在 .template-base.json 的 params 里写 "staging": "off" 并提交`,
      )
  return problems
}

/** 让项目一侧的某项与基准相同，三方合并就按模板的改动走 */
function likeBase(project, base, env, key) {
  const own = member(project, env, key)
  const initial = member(base, env, key)
  if (!initial) return own ? removeMember(project, env, key) : project
  const same =
    own && JSON.stringify(parsedValue(project, own)) === JSON.stringify(parsedValue(base, initial))
  return same ? project : copyMember(project, base, env, key)
}

/**
 * 纯文本改写，便于单测。`project` 等为主 Worker 配置的文本，`front`、`limiter` 为模板给的前置与计数 Worker 配置。
 * 返回调整后的项目主配置、目标主配置、前置与计数配置，以及写进报告的说明。
 */
export function moveToFront({ project, base, target, front, limiter }) {
  const original = project
  const config = parseJsonc(original)
  const problems = unsupported(config, parseJsonc(front), parseJsonc(target))
  if (problems.length) throw new Error(problems.join('\n'))
  const notes = []
  for (const [env, own] of scopes(config)) {
    const label = labelOf(env)
    if (env) {
      const hosts = domains(own)
      if (hosts.some((host) => !placeholder(host))) {
        front = copyMember(front, original, env, 'routes')
        notes.push(`${label} 的域名 ${hosts.join('、')} 已从 ${MAIN_CONFIG} 搬到 ${FRONT_CONFIG}`)
      } else
        notes.push(
          `${FRONT_CONFIG} ${label} 还没有真实域名：切换到前置前要在 routes 里写上该环境的自定义域名，并与 APP_URL 一致`,
        )
      project = likeBase(project, base, env, 'routes')
      for (const key of ['workers_dev', 'preview_urls']) {
        project = likeBase(project, base, env, key)
        if (own[key] ?? config[key])
          notes.push(
            `${label} 的 ${key} 原来是 true，已改为 false：主 Worker 只能经前置访问，切换后原来的 workers.dev 地址不再可用`,
          )
      }
      // 这几项留项目的（运行位置跟着项目的数据库走）。它们紧挨着模板改动的行，直接写进目标一侧，合并时就不冲突
      for (const key of ['name', 'account_id', 'placement'])
        if (member(project, env, key)) {
          target = copyMember(target, project, env, key)
          project = likeBase(project, base, env, key)
        }
    }
    // 前置绑项目实际的主 Worker：项目可能改过名称
    const services = member(front, env, 'services')
    if (own.name && services)
      front =
        front.slice(0, services.valueStart) +
        front
          .slice(services.valueStart, services.end)
          .replace(/("service"\s*:\s*)"[^"]*"/, (_text, key) => key + JSON.stringify(own.name)) +
        front.slice(services.end)
    // 三个 Worker 互相绑定，必须在同一个账号
    if (own.account_id) {
      front = copyMember(front, original, env, 'account_id')
      limiter = limiter && copyMember(limiter, original, env, 'account_id')
    }
  }
  return { project, target, front, limiter, notes }
}

/** 三方合并后的主配置；有冲突时为 null */
function mergedMain(directory, texts) {
  const paths = Object.entries(texts).map(([name, text]) => {
    writeFileSync(join(directory, name), text)
    return join(directory, name)
  })
  const result = gitRaw(directory, ['merge-file', '-p', '--quiet', ...paths])
  return result.status === 0 ? result.stdout : null
}

/** 写盘前核对搬迁结果：`before` 为项目原来的主配置，`main` 与 `front` 为搬完的两份，均已解析 */
export function moveProblems({ before, main, front, limiter, template, jobs }) {
  const problems = []
  for (const [env, section] of scopes(template)) {
    const moved = env ? front.env?.[env] : front
    const lost = Object.keys(section).filter((key) => !(key in (moved ?? {})))
    if (lost.length) problems.push(`${FRONT_CONFIG} ${labelOf(env)} 少了 ${lost.join('、')}`)
    if (!env) continue
    const real = (value) => domains(value).filter((host) => !placeholder(host))
    const expected = real(before.env[env])
    if (expected.toSorted().join() !== real(moved).toSorted().join())
      problems.push(
        `${FRONT_CONFIG} ${labelOf(env)} 的域名应为 ${expected.join('、') || '（没有）'}，搬完是 ${real(moved).join('、') || '（没有）'}`,
      )
  }
  return [...problems, ...checkFrontWorker({ main, front, limiter, jobs })]
}

/** 三方合并有冲突时，按搬迁规则推出冲突解决后应有的主配置，仍能核对其余内容 */
function expectedMain(before, target) {
  const main = structuredClone(before)
  // 模板新加的限流计数绑定；项目自己的 Durable Object 绑定不动
  for (const [env, section] of scopes(main)) {
    const bindings = (value) => value?.durable_objects?.bindings ?? []
    const counter = bindings(env ? target.env?.[env] : target).filter(
      ({ name }) => name === 'RATE_LIMITER',
    )
    const own = bindings(section).filter(({ name }) => name !== 'RATE_LIMITER')
    if (counter.length) section.durable_objects = { bindings: [...own, ...counter] }
  }
  for (const [env, section] of Object.entries(main.env ?? {})) {
    delete section.routes
    Object.assign(section, {
      workers_dev: false,
      preview_urls: false,
      placement: section.placement ?? target.env?.[env]?.placement,
    })
  }
  return main
}

/**
 * 这次同步是否首次引入前置；是则算好并核对要写的内容，再把目标副本换成调整过的。
 * 只写 Git 对象与同步工具自己的 ref，不动项目的分支、索引和文件；不能搬或核对不符时报错。
 * @returns {{project: string, notes: string[]} | null} project 为合并前要写进项目的主配置
 */
export function planFront(project) {
  const front = show(project, targetRef, FRONT_CONFIG)
  const main = show(project, 'HEAD', MAIN_CONFIG)
  const base = show(project, baseRef, MAIN_CONFIG)
  const target = show(project, targetRef, MAIN_CONFIG)
  if (!front || !main || !base || !target || show(project, baseRef, FRONT_CONFIG)) return null
  if (show(project, 'HEAD', FRONT_CONFIG) !== null)
    throw new Error(
      `项目已有自己的 ${FRONT_CONFIG}，不知道该以哪份为准：先把它移到别处并提交，同步后再把自己的改动并进模板给的那份`,
    )
  const limiter = show(project, targetRef, LIMITER_CONFIG)
  const moved = moveToFront({ project: main, base, target, front, limiter })
  const directory = mkdtempSync(join(tmpdir(), 'template-sync-front-'))
  try {
    const before = parseJsonc(main)
    const merged = mergedMain(directory, { project: moved.project, base, target: moved.target })
    const jobs = show(project, 'HEAD', JOBS_CONFIG)
    const problems = moveProblems({
      before,
      main: merged === null ? expectedMain(before, parseJsonc(moved.target)) : parseJsonc(merged),
      front: parseJsonc(moved.front),
      limiter: moved.limiter && parseJsonc(moved.limiter),
      template: parseJsonc(front),
      jobs: jobs && parseJsonc(jobs),
    })
    if (problems.length) throw new Error(`搬迁结果核对不符\n${problems.join('\n')}`)

    const env = { ...identity, GIT_INDEX_FILE: join(directory, 'index') }
    git(project, ['read-tree', targetRef], { env })
    for (const [path, input] of [
      [MAIN_CONFIG, moved.target],
      [FRONT_CONFIG, moved.front],
      ...(moved.limiter ? [[LIMITER_CONFIG, moved.limiter]] : []),
    ]) {
      const blob = git(project, ['hash-object', '-w', '--stdin'], { input })
      git(project, ['update-index', '--cacheinfo', `100644,${blob},${path}`], { env })
    }
    const tree = git(project, ['write-tree'], { env })
    const commit = git(project, ['commit-tree', tree, '-p', targetRef, '-m', 'target-front'], {
      env,
    })
    git(project, ['update-ref', targetRef, commit])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  return { project: moved.project, notes: moved.notes }
}

/** 在同步分支上、逐文件合并之前调用 */
export function applyFront(project, plan) {
  if (gitRaw(project, ['diff', '--quiet', 'HEAD', '--', MAIN_CONFIG]).status !== 0)
    throw new Error(`${MAIN_CONFIG} 在同步期间被改过，没有覆盖`)
  writeFileSync(join(project, MAIN_CONFIG), plan.project)
  git(project, ['add', '--', MAIN_CONFIG])
}

/**
 * 旧闸门不再被任何入口调用，留着会让 `pnpm build` 停下。没改过的空钩子直接删；改过的里面有项目规则，交给人工搬。
 * @returns {{path?: string, conflict?: {path: string, reason: string}, note?: string}} path 为处理过的文件
 */
export function retireOldGate(project) {
  if (show(project, targetRef, OLD_GATE) !== null) return {}
  const [gate] = retainedDeletions(project, [{ status: 'D', path: OLD_GATE }])
  if (!gate) return {}
  if (!gate.modified) {
    git(project, ['rm', '--quiet', '--', OLD_GATE])
    return { path: OLD_GATE, note: `旧闸门 ${OLD_GATE} 没有改过，已删除` }
  }
  return {
    path: OLD_GATE,
    conflict: {
      path: OLD_GATE,
      reason:
        show(project, targetRef, NEW_GATE) === null
          ? '需人工迁移：旧闸门已停用，里面的规则在自托管上从未执行过；确认不需要后删除这个文件'
          : `需人工迁移：旧闸门已停用，把里面的规则搬到 ${NEW_GATE} 后删除这个文件（写法见 apps/web/scripts/old-project-gate.ts）`,
    },
  }
}
