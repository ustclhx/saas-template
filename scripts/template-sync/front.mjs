import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { staticCollection } from '../plugins/static-config.mjs'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { git, gitRaw } from './git.mjs'
import { baseRef, identity, retainedDeletions, targetRef } from './merge.mjs'

/**
 * 首次同步到带前置 Worker 的模板（openspec add-front-worker 任务 3.5）。之后的同步走普通三方合并，不进这里。
 * 公开域名从主 Worker 的配置搬到前置的配置：两份都有会互相抢域名，两份都没有网站就打不开，
 * 逐文件合并看不出这层关系，所以在合并前把双方的文本先调整好。
 */
export const MAIN_CONFIG = 'apps/web/wrangler.jsonc'
export const FRONT_CONFIG = 'apps/web/wrangler.front.jsonc'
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
  if (ownLine && text[end] === '\n') end++
  return {
    start,
    end,
    /** 换到别处时用：逗号按所在位置重写 */
    render: (comma) =>
      `${text.slice(start, item.end)}${comma ? ',' : ''}${trailing}${ownLine ? '\n' : ''}`,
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

const pattern = (route) => (typeof route === 'string' ? route : route.pattern)

/** 前置自己已写了域名时只补缺的几条 */
function addRoutes(text, source, env) {
  const existing = new Set(parsedValue(text, member(text, env, 'routes')).map(pattern))
  const from = member(source, env, 'routes')
  for (const { valueStart, end } of staticCollection(source, from.valueStart).members) {
    const route = source.slice(valueStart, end)
    if (existing.has(pattern(parseJsonc(route)))) continue
    const list = staticCollection(text, member(text, env, 'routes').valueStart)
    const last = list.members.at(-1)
    const at = last ? last.end : list.start + 1
    text = `${text.slice(0, at)}${last ? ', ' : ''}${route}${text.slice(at)}`
  }
  return text
}

/**
 * 纯文本改写，便于单测。`project` 等为主 Worker 配置的文本，`front` 为模板给的前置配置，`ownFront` 为项目已有的前置配置。
 * 返回调整后的项目主配置、目标主配置、前置配置，以及写进报告的说明。
 */
export function moveToFront({ project, base, target, front, ownFront = null }) {
  const notes = []
  const config = parseJsonc(project)
  const targetConfig = parseJsonc(target)
  let next = ownFront ?? front
  for (const env of [undefined, ...Object.keys(config.env ?? {})]) {
    const label = env ? `env.${env}` : '顶层'
    const own = env ? config.env[env] : config
    if (scope(next, env) === undefined) {
      if (own.routes) notes.push(`${FRONT_CONFIG} 没有 ${label}：${MAIN_CONFIG} 该环境的域名没有搬`)
      continue
    }
    // 域名：项目自己写的连注释一起搬走，主配置退回模板原来的写法，三方合并就会按模板删掉它
    const routes = member(project, env, 'routes')
    const baseRoutes = member(base, env, 'routes')
    if (
      env &&
      routes &&
      JSON.stringify(own.routes) !== JSON.stringify(parsedValue(base, baseRoutes) ?? null)
    ) {
      next =
        ownFront && member(next, env, 'routes')
          ? addRoutes(next, project, env)
          : copyMember(next, project, env, 'routes')
      project = baseRoutes
        ? copyMember(project, base, env, 'routes')
        : removeMember(project, env, 'routes')
      notes.push(
        `${label} 的域名 ${own.routes.map(pattern).join('、')} 已从 ${MAIN_CONFIG} 搬到 ${FRONT_CONFIG}`,
      )
    }
    // 前置要绑项目实际的主 Worker：项目改过名称时模板给的名称对不上
    const targetName = (env ? targetConfig.env?.[env] : targetConfig)?.name
    if (own.name && targetName && own.name !== targetName) {
      const services = member(next, env, 'services')
      if (services)
        next =
          next.slice(0, services.valueStart) +
          next
            .slice(services.valueStart, services.end)
            .replaceAll(/("service"\s*:\s*)"([^"]*)"/g, (text, key, name) =>
              name === targetName ? `${key}${JSON.stringify(own.name)}` : text,
            ) +
          next.slice(services.end)
    }
    if (own.account_id && !member(next, env, 'account_id'))
      next = copyMember(next, project, env, 'account_id')
    // 模板这次新增、项目早已自己写了的项：留项目的，免得合并后同一项出现两次
    for (const key of ['workers_dev', 'preview_urls', 'placement'])
      if (member(project, env, key) && !member(base, env, key))
        target = removeMember(target, env, key)
    const moved = env && parsedValue(next, member(next, env, 'routes'))
    if (env && !moved?.some((route) => !pattern(route).endsWith('.invalid')))
      notes.push(
        `${FRONT_CONFIG} ${label} 还没有真实域名：切换到前置前要在 routes 里写上该环境的自定义域名，并与 APP_URL 一致`,
      )
  }
  if (ownFront !== null)
    notes.push(
      `项目已有自己的 ${FRONT_CONFIG}，保留原内容，只补域名、账号与主 Worker 名称；请对照模板的版本核对`,
    )
  return { project, target, front: next, notes }
}

/**
 * 这次同步是否首次引入前置；是则算好要写的内容，不改动任何文件。
 * @returns {ReturnType<typeof moveToFront> & {ownFront: boolean} | null}
 */
export function planFront(project) {
  const front = show(project, targetRef, FRONT_CONFIG)
  const main = show(project, 'HEAD', MAIN_CONFIG)
  const base = show(project, baseRef, MAIN_CONFIG)
  const target = show(project, targetRef, MAIN_CONFIG)
  if (!front || !main || !base || !target || show(project, baseRef, FRONT_CONFIG)) return null
  const ownFront = show(project, 'HEAD', FRONT_CONFIG)
  return {
    ...moveToFront({ project: main, base, target, front, ownFront }),
    ownFront: ownFront !== null,
  }
}

/** 在同步分支上、逐文件合并之前调用：写好项目一侧，并让合并用调整过的目标副本 */
export function applyFront(project, plan) {
  const put = (path, text) => {
    writeFileSync(join(project, path), text)
    git(project, ['add', '--', path])
  }
  put(MAIN_CONFIG, plan.project)
  if (plan.ownFront) put(FRONT_CONFIG, plan.front)
  const directory = mkdtempSync(join(tmpdir(), 'template-sync-index-'))
  try {
    const env = { ...identity, GIT_INDEX_FILE: join(directory, 'index') }
    git(project, ['read-tree', targetRef], { env })
    for (const [path, input] of [
      [MAIN_CONFIG, plan.target],
      [FRONT_CONFIG, plan.front],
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
