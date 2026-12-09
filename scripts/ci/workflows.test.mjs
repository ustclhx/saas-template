// workflow 守卫（docs/ci.md §4、§5、§8、§9）：公开仓库不得把任务派到自建执行机，
// 「可以合并」标签字面量与 plan.mjs 一致，部署排队不丢运行，路径过滤覆盖任务直接读取的文件。
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { READY_LABEL } from './plan.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const WORKFLOWS = join(ROOT, '.github/workflows')
const read = (path) => readFileSync(join(ROOT, path), 'utf8')
const workflowFiles = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name))
const workflow = (name) => read(`.github/workflows/${name}`)

/** on: 下的顶层触发名 */
function triggers(text) {
  const block = /^on:\n((?:(?: {2}.*)?\n)+)/m.exec(text)?.[1] ?? ''
  return [...block.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1])
}

test('公开仓库的 workflow 不用 pull_request_target，也不把任务派到自建执行机', () => {
  for (const name of workflowFiles) {
    const text = workflow(name)
    assert.doesNotMatch(
      text,
      /pull_request_target/,
      `${name}：不使用 pull_request_target（docs/ci.md §8）`,
    )
    for (const line of text.split('\n').filter((l) => /^\s*runs-on:/.test(l))) {
      assert.doesNotMatch(
        line,
        /self-hosted|saas-e2e|macOS/,
        `${name}：${line.trim()}——公开仓库不注册自建执行机，Mac 只在私有仓库里调用可复用 workflow（docs/ci.md §8）`,
      )
      if (/inputs\./.test(line))
        assert.deepEqual(
          triggers(text),
          ['workflow_call'],
          `${name}：runs-on 来自 inputs 时只能是纯可复用 workflow，避免公开仓库的触发选到自建执行机`,
        )
    }
  }
})

test('可复用 e2e workflow 在自建执行机上先核对触发方式与 main，再运行检出的代码', () => {
  const reusable = workflowFiles.filter((name) =>
    /runs-on: \$\{\{ fromJSON\(inputs\./.test(workflow(name)),
  )
  assert.ok(reusable.length > 0)
  for (const name of reusable) {
    const text = workflow(name)
    const refuse = text.indexOf('Refuse untrusted trigger on self-hosted runner')
    const checkout = text.indexOf('uses: actions/checkout@')
    const onMain = text.indexOf('Require a commit already on main')
    const firstLocal = text.indexOf('uses: ./')
    assert.ok(refuse !== -1 && refuse < checkout, `${name}：检出前要拒绝定时与手动以外的触发`)
    assert.ok(
      onMain !== -1 && onMain < firstLocal,
      `${name}：运行本地 action 前要核对提交在 main 上`,
    )
    assert.doesNotMatch(text, /secrets[.:]/, `${name}：不读取 secrets`)
  }
})

test('ci.yml 的标签字面量与 plan.mjs 的 READY_LABEL 一致', () => {
  const labels = [
    ...workflow('ci.yml').matchAll(/github\.event\.label\.name [!=]= '([^']*)'/g),
  ].map((m) => m[1])
  assert.ok(labels.length >= 3)
  for (const label of labels) assert.equal(label, READY_LABEL, '改标签名时同步 ci.yml')
})

test('部署与发布的排队运行逐个保留（queue: max）', () => {
  for (const name of ['deploy-staging.yml', 'deploy-production.yml', 'selfhost-publish.yml']) {
    if (!existsSync(join(WORKFLOWS, name))) continue
    const block = /^concurrency:\n((?: {2}.*\n)+)/m.exec(workflow(name))?.[1] ?? ''
    assert.match(block, /cancel-in-progress: false/, name)
    assert.match(
      block,
      /queue: max/,
      `${name}：默认只留一个排队运行，较早的会被替换（docs/ci.md §4）`,
    )
  }
})

/** GitHub 路径过滤：按顺序匹配，! 开头的排除前面的匹配 */
function matchesPaths(patterns, file) {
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

function anchoredPaths(text) {
  const block = /paths: &[\w-]+\n((?: {6}.*\n)+)/.exec(text)?.[1] ?? ''
  return [...block.matchAll(/^ {6}- '([^']+)'/gm)].map((m) => m[1])
}

/** 本仓库脚本的相对 import 闭包 */
function localImports(entries) {
  const seen = new Set()
  const queue = [...entries]
  while (queue.length) {
    const file = queue.pop()
    if (seen.has(file) || !existsSync(join(ROOT, file))) continue
    seen.add(file)
    for (const m of read(file).matchAll(/(?:import|from)\s*\(?\s*['"](\.[^'"]+)['"]/g))
      queue.push(relative(ROOT, resolve(dirname(join(ROOT, file)), m[1])))
  }
  return [...seen]
}

/** workflow 用到的本地 action 及其嵌套引用 */
function localActions(text) {
  const seen = new Set()
  const queue = [...text.matchAll(/uses: \.\/(\.github\/actions\/[\w-]+)/g)].map((m) => m[1])
  while (queue.length) {
    const dir = queue.pop()
    if (seen.has(dir)) continue
    seen.add(dir)
    for (const m of read(`${dir}/action.yml`).matchAll(/uses: \.\/(\.github\/actions\/[\w-]+)/g))
      queue.push(m[1])
  }
  return [...seen]
}

test('Selfhost 路径过滤覆盖任务直接读取的脚本、共用步骤、模板开关与依赖清单', () => {
  const required = {
    'selfhost-features.yml': [
      ...localImports(['scripts/selfhost-features.mjs', 'scripts/create-project.mjs']),
      'template.config.ts',
      'pnpm-lock.yaml',
      'package.json',
      'apps/web/package.json',
    ],
    'selfhost-images.yml': ['template.config.ts', 'pnpm-lock.yaml', 'package.json'],
    'selfhost-deploy.yml': ['deploy/selfhost/deploy.py'],
  }
  for (const [name, files] of Object.entries(required)) {
    if (!existsSync(join(WORKFLOWS, name))) continue
    const text = workflow(name)
    const paths = anchoredPaths(text)
    assert.ok(paths.length > 0, name)
    for (const file of [...files, ...localActions(text).map((dir) => `${dir}/action.yml`)])
      assert.ok(matchesPaths(paths, file), `${name} 的路径表没有覆盖 ${file}`)
    assert.ok(!matchesPaths(paths, 'docs/ci.md'), `${name}：纯文档不触发`)
  }
})
