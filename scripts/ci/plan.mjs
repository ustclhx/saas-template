#!/usr/bin/env node
// CI 计划：决定 .github/workflows/ci.yml 本次运行 full / fast / docs / reuse 中的哪一种。
// - docs：变更全部是不进入构建与包测试的文档，只跑读取文档与技能的校验（pnpm check:docs），不跑测试。
// - fast：PR 还没打「可以合并」标签，只跑快检查（lint、类型检查、单元与包测试）；
//   打标签后（及其后每次推送）走 full，整套检查在合并前跑一次（docs/ci.md §2）。
// - reuse：main 上的 push 提交与其 PR 已成功全量测试过的合并树完全相同，跳过重复测试。
// 另输出 node：Node 目标的三个 job（NODE_JOBS）是否运行。PR 的整套检查只在改动命中 Selfhost images 的
// 路径表时运行；main push 一律运行（不看路径、文档或复用），每个可发版提交都有 Node 结果；手动运行与回退也运行（docs/ci.md §2）。
// 任何不确定（缺数据、API 失败、事件不认识、树不一致）都回退 full；脚本自身从不因此失败。
import { execFileSync } from 'node:child_process'
import { appendFileSync, lstatSync, readFileSync } from 'node:fs'
import { isMain } from '../lib/is-main.mjs'

export const WORKFLOW_FILE = 'ci.yml'
export const TESTED_JOB_PREFIX = 'tested-tree '
// 合并前整套检查的触发标签；改名时同步 docs/ci.md 与 GitHub 仓库里的标签
export const READY_LABEL = '可以合并'
// 无关标签的 labeled 事件只跑 result 并以此命名（ci.yml），复用判断跳过这类运行
export const IGNORED_LABEL_JOB = 'CI ignored label'
// Node 目标的 job id（ci.yml）；PR 上按 Selfhost images 的路径表决定是否运行
export const NODE_JOBS = ['node-web', 'node-jobs', 'node-build']
// 路径表只维护在这个 workflow 的 on.pull_request.paths（main push 用 YAML 锚点引用同一份），plan 运行时解析，不另抄一份
export const IMAGE_PATHS_WORKFLOW = '.github/workflows/selfhost-images.yml'
const FULL_SHA = /^[0-9a-f]{40}$/
const DOCS_PATHS_CONFIG = '.github/ci-docs-paths.json'

// 默认文档路径；衍生项目只能追加受限的目录前缀。
const DOCS_PATTERNS = [/^docs\//, /^openspec\//, /^[^/]+\.md$/, /^\.(?:agents|claude|omp)\/.+\.md$/]
const PROTECTED_DIRS = ['apps/', 'packages/', 'scripts/', 'deploy/', '.github/']

export function isDocsPath(path) {
  return DOCS_PATTERNS.some((re) => re.test(path))
}

/** 空变更也按 full：说明不了本次提交被测过 */
export function classify(paths, extraDirs = []) {
  return paths.length > 0 &&
    paths.every((path) => isDocsPath(path) || extraDirs.some((dir) => path.startsWith(dir)))
    ? 'docs'
    : 'full'
}

/**
 * workflow 的 on.pull_request.paths，用 yaml 包按 YAML 语义解析（锚点、引号、注释、空行都按规范处理）。
 * yaml 是根 devDependency；changes job 只在可能走整套检查的 PR 上安装依赖，其余运行不需要它。
 * 取不到、解析失败或不是非空的纯字符串列表时返回 null，调用方按「读不全」处理。
 */
export async function pullRequestPaths(text) {
  if (typeof text !== 'string') return null
  try {
    const { parse } = await import('yaml')
    const paths = parse(text)?.on?.pull_request?.paths
    return Array.isArray(paths) && paths.length > 0 && paths.every((p) => typeof p === 'string')
      ? paths
      : null
  } catch {
    return null
  }
}

/**
 * ci.yml 里是否有 Node 目标的 job：用 yaml 包按 YAML 语义解析（行尾注释、引号键、流式写法都按规范处理）。
 * 只有确认 jobs 是非空映射且不含 NODE_JOBS 时才返回 false（衍生项目删掉了自托管交付层）；
 * 读不到、yaml 不可用、解析失败或 jobs 形状不对都按有处理，计划照旧按路径表决定。
 */
export async function hasNodeJobs(text) {
  if (typeof text !== 'string') return true
  try {
    const { parse } = await import('yaml')
    const jobs = parse(text)?.jobs
    if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) return true
    const ids = Object.keys(jobs)
    return ids.length === 0 || NODE_JOBS.some((id) => ids.includes(id))
  } catch {
    return true
  }
}

/** GitHub 路径过滤：按顺序匹配，! 开头的排除前面的匹配 */
export function matchesPaths(patterns, file) {
  const toRe = (glob) =>
    new RegExp(
      `^${glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\/?/g, '<GLOBSTAR>')
        .replace(/\*/g, '[^/]*')
        .replace(/<GLOBSTAR>/g, '(?:.*/)?.*')}$`,
    )
  let matched = false
  for (const pattern of patterns)
    if (pattern.startsWith('!')) {
      if (matched && toRe(pattern.slice(1)).test(file)) matched = false
    } else if (toRe(pattern).test(file)) matched = true
  return matched
}

/** PR 整套检查是否跑 Node 目标：读不到路径表时按命中处理（宁可多跑） */
async function hitsImagePaths(paths, workflowText) {
  const patterns = await pullRequestPaths(workflowText)
  if (!patterns)
    return { node: true, why: `读不全 ${IMAGE_PATHS_WORKFLOW} 的路径表，照跑 Node 目标` }
  const hit = paths.find((path) => matchesPaths(patterns, path))
  return hit
    ? { node: true, why: `${hit} 命中 Selfhost images 路径表` }
    : { node: false, why: '没有改动命中 Selfhost images 路径表，跳过 Node 目标' }
}

function isDirectoryPrefix(path) {
  return (
    typeof path === 'string' &&
    path.endsWith('/') &&
    !/[\\:*?[\]{}\p{Cc}]/u.test(path) &&
    path
      .slice(0, -1)
      .split('/')
      .every((part) => part && part !== '.' && part !== '..')
  )
}

function parseDocsPaths(contents, onWarning) {
  if (contents === undefined) return []
  let dirs
  try {
    dirs = JSON.parse(contents)
  } catch {
    throw new Error(`${DOCS_PATHS_CONFIG} 不是有效的 JSON`)
  }
  if (!Array.isArray(dirs) || !dirs.every(isDirectoryPrefix))
    throw new Error(`${DOCS_PATHS_CONFIG} 须为由以 / 结尾的仓库相对目录组成的 JSON 数组`)

  return dirs.filter((dir) => {
    if (!PROTECTED_DIRS.some((protectedDir) => dir.startsWith(protectedDir))) return true
    onWarning?.(`${DOCS_PATHS_CONFIG} 中的 ${JSON.stringify(dir)} 涉及代码或 CI 配置，已忽略`)
    return false
  })
}

/**
 * 找到合并出 sha 的 PR，并确认该 PR 最近一次 CI 已在完全相同的树上全量通过。
 * @param {{ repo: string, sha: string, tree: string, api: {
 *   pullsForCommit: (sha: string) => Promise<any[]>,
 *   ciRuns: (headSha: string) => Promise<any[]>,
 *   runJobs: (runId: number) => Promise<any[]>,
 * }, pr?: any }} input
 * @returns {Promise<{ reuse: boolean, reason: string, run?: string }>}
 */
export async function findReuse({ repo, sha, tree, api, pr }) {
  if (!FULL_SHA.test(tree ?? '')) return { reuse: false, reason: '树哈希无效' }
  if (!pr) {
    if (!FULL_SHA.test(sha ?? '')) return { reuse: false, reason: '提交 SHA 无效' }
    const merged = (await api.pullsForCommit(sha)).filter(
      (p) =>
        p.merged_at &&
        p.merge_commit_sha === sha &&
        p.base?.ref === 'main' &&
        p.head?.repo?.full_name === repo,
    )
    if (merged.length !== 1)
      return { reuse: false, reason: `找到 ${merged.length} 个由此提交合并的本仓库 PR` }
    pr = merged[0]
  }
  const head = pr.head?.sha
  if (!FULL_SHA.test(head ?? '')) return { reuse: false, reason: `PR #${pr.number} 缺少 head SHA` }
  const runs = (await api.ciRuns(head))
    .filter(
      (run) =>
        run.head_sha === head &&
        run.event === 'pull_request' &&
        run.head_branch === pr.head.ref &&
        run.head_repository?.full_name === repo,
    )
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)
  // 只看最近一次检查运行：较新的运行未完成或失败时，不回头采信更早的成功结果。
  // 无关标签触发的运行不做检查，跳过它们（未完成时无法判断，按最近一次处理，回退 full）。
  let latest
  let jobs
  for (const run of runs) {
    if (run.status === 'completed') {
      const runJobs = await api.runJobs(run.id)
      if (runJobs.some((job) => job.name === IGNORED_LABEL_JOB)) continue
      jobs = runJobs
    }
    latest = run
    break
  }
  if (!latest) return { reuse: false, reason: `PR #${pr.number} 的 head ${head} 没有 CI 运行` }
  if (latest.status !== 'completed' || latest.conclusion !== 'success')
    return {
      reuse: false,
      reason: `PR #${pr.number} 最近一次 CI 为 ${latest.status}/${latest.conclusion}`,
      run: latest.html_url,
    }
  const tested = jobs.filter((job) => job.name?.startsWith(TESTED_JOB_PREFIX))
  if (tested.length !== 1 || tested[0].conclusion !== 'success')
    return {
      reuse: false,
      reason: `PR #${pr.number} 的 CI 没有成功的全量测试记录（${tested.map((j) => `${j.name}=${j.conclusion}`).join(', ') || '无'}）`,
      run: latest.html_url,
    }
  const testedTree = tested[0].name.slice(TESTED_JOB_PREFIX.length).trim()
  if (testedTree !== tree)
    return {
      reuse: false,
      reason: `树不一致：PR 测试 ${testedTree}，本次 ${tree}`,
      run: latest.html_url,
    }
  return {
    reuse: true,
    reason: `PR #${pr.number} 的 CI 已在同一棵树 ${tree} 上全量通过`,
    run: latest.html_url,
  }
}

/**
 * @param {{
 *   event: string, ref: string, sha: string, repo: string,
 *   prHead?: string, before?: string, prLabels?: string[],
 *   git: { parents: (rev: string) => string[], tree: (rev: string) => string,
 *          changed: (from: string, to: string) => string[], isAncestor: (a: string, b: string) => boolean,
 *          exists: (rev: string) => boolean, readDocsPathsConfig?: () => string | undefined,
 *          readImagePathsWorkflow?: () => string | undefined, readCiWorkflow?: () => string | undefined },
 *   api: Parameters<typeof findReuse>[0]['api'],
 *   onWarning?: (message: string) => void,
 * }} input
 * @returns {Promise<{ mode: 'full' | 'fast' | 'docs' | 'reuse', tree: string, node: boolean, reason: string, run?: string }>}
 */
export async function plan(input) {
  const result = await planMode(input)
  // 只有 PR 按路径表决定；main push、手动运行与其他事件一律跑 Node 目标（仓库没有 Node 目标时如实输出 false）
  if (input.event === 'pull_request') return result
  return { ...result, node: await repoHasNodeJobs(input.git) }
}

/** 读 ci.yml 判断有没有 Node 目标；读取出错按有处理 */
async function repoHasNodeJobs(git) {
  let text
  try {
    text = git.readCiWorkflow?.()
  } catch {
    text = undefined
  }
  return hasNodeJobs(text)
}

async function planMode({ event, ref, sha, repo, prHead, before, prLabels, git, api, onWarning }) {
  let tree = ''
  try {
    tree = git.tree(sha)
    let base
    if (event === 'pull_request') {
      // actions/checkout 检出 refs/pull/N/merge：第一父提交是当时的 base，第二父是 PR head
      const parents = git.parents(sha)
      if (parents.length !== 2 || parents[1] !== prHead)
        return { mode: 'full', tree, node: true, reason: '检出提交不是该 PR head 的合并提交' }
      base = parents[0]
    } else if (event === 'push') {
      if (!FULL_SHA.test(before ?? '') || /^0+$/.test(before))
        return { mode: 'full', tree, node: true, reason: '新分支或缺少 before' }
      if (!git.exists(before) || !git.isAncestor(before, sha))
        return { mode: 'full', tree, node: true, reason: 'before 不可达或非祖先（强推）' }
      base = before
    } else if (event === 'workflow_dispatch') {
      return { mode: 'full', tree, node: true, reason: '手动运行跑全部 job' }
    } else {
      return { mode: 'full', tree, node: true, reason: `${event} 事件总是全量运行` }
    }
    const paths = git.changed(base, sha)
    const extraDirs = parseDocsPaths(git.readDocsPathsConfig?.(), onWarning)
    if (classify(paths, extraDirs) === 'docs')
      return { mode: 'docs', tree, node: false, reason: `${paths.length} 个变更文件都是文档` }
    if (event === 'pull_request') {
      if (!prLabels?.includes(READY_LABEL))
        return {
          mode: 'fast',
          tree,
          node: false,
          reason: `${paths.length} 个变更文件包含代码或配置；未打「${READY_LABEL}」标签，只跑快检查`,
        }
      // 仓库没有 Node 目标（衍生项目删掉了自托管交付层）：不读路径表，说明里也不提 Node 目标
      if (!(await repoHasNodeJobs(git)))
        return {
          mode: 'full',
          tree,
          node: false,
          reason: `已打「${READY_LABEL}」标签，跑合并前整套检查`,
        }
      let images
      try {
        images = git.readImagePathsWorkflow?.()
      } catch {
        images = undefined
      }
      const { node, why } = await hitsImagePaths(paths, images)
      return {
        mode: 'full',
        tree,
        node,
        reason: `已打「${READY_LABEL}」标签，跑合并前整套检查；${why}`,
      }
    }
    if (event !== 'push' || ref !== 'refs/heads/main')
      return { mode: 'full', tree, node: true, reason: `${paths.length} 个变更文件包含代码或配置` }
    const reuse = await findReuse({ repo, sha, tree, api })
    return {
      mode: reuse.reuse ? 'reuse' : 'full',
      tree,
      node: true,
      reason: reuse.reason,
      run: reuse.run,
    }
  } catch (error) {
    return {
      mode: 'full',
      tree,
      node: true,
      reason: `计划失败，回退全量：${error?.message ?? error}`,
    }
  }
}

const exec = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20 })
const sh = (cmd, args) => exec(cmd, args).trim()

export const localGit = {
  parents: (rev) => sh('git', ['rev-list', '--parents', '-n', '1', rev]).split(/\s+/).slice(1),
  tree: (rev) => sh('git', ['rev-parse', `${rev}^{tree}`]),
  // 保留原样路径；禁用重命名识别，移入 docs/ 的代码文件也会以删除旧路径的形式出现。
  changed: (from, to) =>
    exec('git', ['diff', '--no-renames', '--name-only', '-z', from, to])
      .split('\0')
      .filter(Boolean),
  readDocsPathsConfig: () => {
    const path = new URL(`../../${DOCS_PATHS_CONFIG}`, import.meta.url)
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return undefined
      if (!stat.isFile()) throw new Error('需要普通文件')
      return readFileSync(path, 'utf8')
    } catch (error) {
      throw new Error(`无法读取 ${DOCS_PATHS_CONFIG}（${error.code ?? error.message}）`, {
        cause: error,
      })
    }
  },
  // 读不到（衍生项目删掉了该 workflow）时返回 undefined，计划按命中处理
  readImagePathsWorkflow: () => {
    try {
      return readFileSync(new URL(`../../${IMAGE_PATHS_WORKFLOW}`, import.meta.url), 'utf8')
    } catch {
      return undefined
    }
  },
  // 读不到时返回 undefined，按有 Node 目标处理
  readCiWorkflow: () => {
    try {
      return readFileSync(
        new URL(`../../.github/workflows/${WORKFLOW_FILE}`, import.meta.url),
        'utf8',
      )
    } catch {
      return undefined
    }
  },
  isAncestor: (a, b) => {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', a, b])
      return true
    } catch {
      return false
    }
  },
  exists: (rev) => {
    try {
      execFileSync('git', ['cat-file', '-e', `${rev}^{commit}`], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  },
}

export function ghApi(repo) {
  const get = (path) =>
    JSON.parse(sh('gh', ['api', '-H', 'Accept: application/vnd.github+json', path]))
  return {
    pullsForCommit: async (sha) => get(`repos/${repo}/commits/${sha}/pulls?per_page=100`),
    ciRuns: async (head) =>
      get(
        `repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?event=pull_request&head_sha=${head}&per_page=100`,
      ).workflow_runs,
    runJobs: async (id) =>
      get(`repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`).jobs,
    pull: async (number) => get(`repos/${repo}/pulls/${number}`),
  }
}

/** PR_LABELS 是 toJSON(github.event.pull_request.labels.*.name)；读不出时按没有标签（fast，不会少跑合并前检查） */
export function parseLabels(json) {
  try {
    const labels = JSON.parse(json ?? '[]')
    return Array.isArray(labels) ? labels.filter((label) => typeof label === 'string') : []
  } catch {
    return []
  }
}

function report(env, line) {
  console.log(line)
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`)
}

async function main(argv, env) {
  const repo = env.GITHUB_REPOSITORY
  const api = ghApi(repo)
  const flag = (name) => {
    const i = argv.indexOf(name)
    return i === -1 ? undefined : argv[i + 1]
  }
  // 演练：只计算复用判断并打印，不影响本次运行模式。--probe-sha 走完整的「提交 → PR」查找；
  // --probe-pr 跳过查找，配合 --tree 验证尚未合并的 PR（树可用 git merge-tree --write-tree 预先算出）。
  const probeSha = flag('--probe-sha') ?? env.CI_PLAN_PROBE_SHA
  const probePr = flag('--probe-pr')
  if (probeSha || probePr) {
    let result
    try {
      const sha = probeSha ? sh('git', ['rev-parse', `${probeSha}^{commit}`]) : undefined
      const tree = flag('--tree') ?? localGit.tree(sha)
      const pr = probePr ? await api.pull(Number(probePr)) : undefined
      result = await findReuse({ repo, sha, tree, api, pr })
    } catch (error) {
      result = { reuse: false, reason: `演练失败：${error?.message ?? error}` }
    }
    report(
      env,
      `复用演练（${probeSha ?? `PR #${probePr}`}）：${result.reuse ? '会复用' : '不复用'}。${result.reason}${result.run ? `（${result.run}）` : ''}`,
    )
    if (!env.GITHUB_OUTPUT) return
  }
  const result = await plan({
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    sha: env.GITHUB_SHA,
    repo,
    prHead: env.PR_HEAD_SHA,
    before: env.PUSH_BEFORE,
    prLabels: parseLabels(env.PR_LABELS),
    git: localGit,
    api,
    onWarning: (message) => report(env, `警告：${message}`),
  })
  report(
    env,
    `CI 计划：${result.mode}${result.node ? '（含 Node 目标）' : ''}。${result.reason}${result.run ? `（${result.run}）` : ''}`,
  )
  if (env.GITHUB_OUTPUT)
    appendFileSync(
      env.GITHUB_OUTPUT,
      `mode=${result.mode}\ntree=${result.tree}\nnode=${result.node}\n`,
    )
}

if (isMain(import.meta.url)) {
  await main(process.argv.slice(2), process.env)
}
