import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classify,
  findReuse,
  hasNodeJobs,
  IGNORED_LABEL_JOB,
  isDocsPath,
  localGit,
  parseLabels,
  plan,
  pullRequestPaths,
  READY_LABEL,
  TESTED_JOB_PREFIX,
} from './plan.mjs'

const REPO = 'acme/saas'
const sha = (c) => c.repeat(40)
const MERGE = sha('a')
const HEAD = sha('b')
const BASE = sha('c')
const TREE = sha('d')

test('文档路径只认 docs/、openspec/、根 .md 与代理技能 .md', () => {
  for (const path of [
    'docs/README.md',
    'docs/runbooks/x.json',
    'openspec/changes/x/tasks.md',
    'AGENTS.md',
    'README.md',
    '.agents/skills/new-page/SKILL.md',
    '.claude/commands/opsx/apply.md',
  ])
    assert.ok(isDocsPath(path), path)
  for (const path of [
    'apps/web/content/blog/en/hello.mdx',
    'apps/web/content/docs/en/configuration.md',
    'packages/ai/src/media/fixtures/README.md',
    'scripts/probes/latency/README.md',
    'deploy/selfhost/README.md',
    '.github/workflows/ci.yml',
    '.agents/skills/x/run.sh',
    'docs.md/evil.ts',
    'package.json',
  ])
    assert.ok(!isDocsPath(path), path)
})

test('classify：全部是文档才算 docs，空变更按 full', () => {
  assert.equal(classify(['docs/a.md', 'openspec/b.md']), 'docs')
  assert.equal(classify(['docs/a.md', 'apps/web/src/x.ts']), 'full')
  assert.equal(classify([]), 'full')
})

function fakeApi({ pulls = [], runs = [], jobs = {}, fail } = {}) {
  const calls = []
  const wrap = (name, value) => async (arg) => {
    calls.push(`${name}:${arg}`)
    if (fail === name) throw new Error(`${name} 500`)
    return typeof value === 'function' ? value(arg) : value
  }
  return {
    calls,
    pullsForCommit: wrap('pulls', pulls),
    ciRuns: wrap('runs', runs),
    runJobs: wrap('jobs', (id) => jobs[id] ?? []),
  }
}

const mergedPr = (over = {}) => ({
  number: 7,
  merged_at: '2026-11-18T00:00:00Z',
  merge_commit_sha: MERGE,
  base: { ref: 'main' },
  head: { sha: HEAD, ref: 'feat', repo: { full_name: REPO } },
  ...over,
})
const prRun = (over = {}) => ({
  id: 1,
  head_sha: HEAD,
  event: 'pull_request',
  head_branch: 'feat',
  head_repository: { full_name: REPO },
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-11-17T00:00:00Z',
  html_url: 'https://example/run/1',
  ...over,
})
const testedJob = (tree = TREE, conclusion = 'success') => ({
  name: `${TESTED_JOB_PREFIX}${tree}`,
  conclusion,
})
const reuseInput = (api) => ({ repo: REPO, sha: MERGE, tree: TREE, api })

test('findReuse：PR 最近一次 CI 在同一棵树上全量通过时复用', async () => {
  const api = fakeApi({
    pulls: [mergedPr()],
    runs: [prRun()],
    jobs: { 1: [{ name: 'lint', conclusion: 'success' }, testedJob()] },
  })
  const result = await findReuse(reuseInput(api))
  assert.equal(result.reuse, true, result.reason)
  assert.deepEqual(api.calls, [`pulls:${MERGE}`, `runs:${HEAD}`, 'jobs:1'])
})

test('findReuse：跳过较新的无关标签运行，按其前一次检查运行判断', async () => {
  const ignored = prRun({ id: 2, created_at: '2026-11-17T01:00:00Z' })
  const api = fakeApi({
    pulls: [mergedPr()],
    runs: [prRun(), ignored],
    jobs: { 1: [testedJob()], 2: [{ name: IGNORED_LABEL_JOB, conclusion: 'success' }] },
  })
  const result = await findReuse(reuseInput(api))
  assert.equal(result.reuse, true, result.reason)
  assert.deepEqual(api.calls, [`pulls:${MERGE}`, `runs:${HEAD}`, 'jobs:2', 'jobs:1'])

  const running = fakeApi({
    pulls: [mergedPr()],
    runs: [prRun(), { ...ignored, status: 'in_progress', conclusion: null }],
    jobs: { 1: [testedJob()] },
  })
  assert.equal((await findReuse(reuseInput(running))).reuse, false)
})

test('findReuse：任何不一致都不复用', async (t) => {
  const cases = {
    树不同: { pulls: [mergedPr()], runs: [prRun()], jobs: { 1: [testedJob(sha('e'))] } },
    全量记录失败: {
      pulls: [mergedPr()],
      runs: [prRun()],
      jobs: { 1: [testedJob(TREE, 'failure')] },
    },
    文档模式跳过了全量: {
      pulls: [mergedPr()],
      runs: [prRun()],
      jobs: { 1: [{ name: `${TESTED_JOB_PREFIX}`, conclusion: 'skipped' }] },
    },
    没有全量记录: { pulls: [mergedPr()], runs: [prRun()], jobs: { 1: [] } },
    重复的全量记录: {
      pulls: [mergedPr()],
      runs: [prRun()],
      jobs: { 1: [testedJob(), testedJob()] },
    },
    运行失败: {
      pulls: [mergedPr()],
      runs: [prRun({ conclusion: 'failure' })],
      jobs: { 1: [testedJob()] },
    },
    较新的运行未成功: {
      pulls: [mergedPr()],
      runs: [
        prRun(),
        prRun({ id: 2, created_at: '2026-11-17T01:00:00Z', conclusion: 'cancelled' }),
      ],
      jobs: { 1: [testedJob()] },
    },
    较新的运行进行中: {
      pulls: [mergedPr()],
      runs: [prRun(), prRun({ id: 2, created_at: '2026-11-17T01:00:00Z', status: 'in_progress' })],
      jobs: { 1: [testedJob()] },
    },
    没有运行: { pulls: [mergedPr()], runs: [], jobs: {} },
    运行来自其他分支: {
      pulls: [mergedPr()],
      runs: [prRun({ head_branch: 'other' })],
      jobs: { 1: [testedJob()] },
    },
    运行来自分叉仓库: {
      pulls: [mergedPr()],
      runs: [prRun({ head_repository: { full_name: 'evil/saas' } })],
      jobs: { 1: [testedJob()] },
    },
    运行事件不是PR: {
      pulls: [mergedPr()],
      runs: [prRun({ event: 'push' })],
      jobs: { 1: [testedJob()] },
    },
    PR来自分叉: {
      pulls: [mergedPr({ head: { sha: HEAD, ref: 'feat', repo: { full_name: 'evil/saas' } } })],
      runs: [prRun()],
      jobs: { 1: [testedJob()] },
    },
    PR未合并: {
      pulls: [mergedPr({ merged_at: null })],
      runs: [prRun()],
      jobs: { 1: [testedJob()] },
    },
    合并提交不是本次: {
      pulls: [mergedPr({ merge_commit_sha: sha('f') })],
      runs: [prRun()],
      jobs: { 1: [testedJob()] },
    },
    PR目标不是main: {
      pulls: [mergedPr({ base: { ref: 'release' } })],
      runs: [prRun()],
      jobs: { 1: [testedJob()] },
    },
    多个PR: {
      pulls: [mergedPr(), mergedPr({ number: 8 })],
      runs: [prRun()],
      jobs: { 1: [testedJob()] },
    },
    没有PR: { pulls: [], runs: [prRun()], jobs: { 1: [testedJob()] } },
  }
  for (const [name, data] of Object.entries(cases))
    await t.test(name, async () => {
      const result = await findReuse(reuseInput(fakeApi(data)))
      assert.equal(result.reuse, false)
      assert.ok(result.reason)
    })
  await t.test('树哈希为空', async () => {
    const api = fakeApi({ pulls: [mergedPr()], runs: [prRun()], jobs: { 1: [testedJob('')] } })
    assert.equal((await findReuse({ ...reuseInput(api), tree: '' })).reuse, false)
  })
})

test('findReuse：重跑后的运行只按最新一次 attempt 的结论', async () => {
  // runJobs 使用 filter=latest；最新 attempt 成功即视为成功（与合并门槛一致）
  const api = fakeApi({
    pulls: [mergedPr()],
    runs: [prRun({ run_attempt: 2 })],
    jobs: { 1: [testedJob()] },
  })
  assert.equal((await findReuse(reuseInput(api))).reuse, true)
})

function fakeGit({ parents = {}, trees = {}, changed = [], ancestor = true, exists = true } = {}) {
  return {
    parents: (rev) => parents[rev] ?? [],
    tree: (rev) => trees[rev] ?? TREE,
    changed: () => changed,
    isAncestor: () => ancestor,
    exists: () => exists,
  }
}
const okApi = () => fakeApi({ pulls: [mergedPr()], runs: [prRun()], jobs: { 1: [testedJob()] } })
const pushInput = (git, api = okApi(), over = {}) => ({
  event: 'push',
  ref: 'refs/heads/main',
  sha: MERGE,
  repo: REPO,
  before: BASE,
  git,
  api,
  ...over,
})

test('plan：PR 只改文档时走 docs，并记录合并树', async () => {
  const git = fakeGit({ parents: { [MERGE]: [BASE, HEAD] }, changed: ['docs/a.md'] })
  const result = await plan({
    event: 'pull_request',
    ref: 'refs/pull/7/merge',
    sha: MERGE,
    prHead: HEAD,
    repo: REPO,
    git,
    api: fakeApi(),
  })
  assert.deepEqual([result.mode, result.tree], ['docs', TREE])
})

test('plan：PR 含代码未打标签走 fast，打「可以合并」后走 full，都不查询复用', async () => {
  const run = async (prLabels) => {
    const api = fakeApi()
    const git = fakeGit({ parents: { [MERGE]: [BASE, HEAD] }, changed: ['apps/web/src/a.ts'] })
    const result = await plan({
      event: 'pull_request',
      ref: 'refs/pull/7/merge',
      sha: MERGE,
      prHead: HEAD,
      repo: REPO,
      prLabels,
      git,
      api,
    })
    assert.deepEqual(api.calls, [])
    return result.mode
  }
  assert.equal(await run(undefined), 'fast')
  assert.equal(await run(['bug']), 'fast')
  assert.equal(await run(['bug', READY_LABEL]), 'full')
})

test('plan：已打标签的 PR 只改文档仍走 docs', async () => {
  const git = fakeGit({ parents: { [MERGE]: [BASE, HEAD] }, changed: ['docs/a.md'] })
  const result = await plan({
    event: 'pull_request',
    ref: 'refs/pull/7/merge',
    sha: MERGE,
    prHead: HEAD,
    repo: REPO,
    prLabels: [READY_LABEL],
    git,
    api: fakeApi(),
  })
  assert.equal(result.mode, 'docs')
})

test('parseLabels：读不出标签时按没有标签', () => {
  assert.deepEqual(parseLabels(JSON.stringify(['a', READY_LABEL])), ['a', READY_LABEL])
  for (const bad of [undefined, '', 'not json', '{"a":1}', '[1]'])
    assert.deepEqual(parseLabels(bad).includes(READY_LABEL), false)
})

test('plan：PR 检出不是 head 的合并提交时走 full', async () => {
  const git = fakeGit({ parents: { [MERGE]: [BASE] }, changed: ['docs/a.md'] })
  const result = await plan({
    event: 'pull_request',
    ref: 'refs/pull/7/merge',
    sha: MERGE,
    prHead: HEAD,
    repo: REPO,
    git,
    api: fakeApi(),
  })
  assert.equal(result.mode, 'full')
})

test('plan：main push 与已测合并树一致时 reuse，不一致时 full', async () => {
  const git = fakeGit({ changed: ['apps/web/src/a.ts'] })
  assert.equal((await plan(pushInput(git))).mode, 'reuse')
  const moved = fakeGit({ changed: ['apps/web/src/a.ts'], trees: { [MERGE]: sha('e') } })
  assert.equal((await plan(pushInput(moved))).mode, 'full')
})

test('plan：main push 只改文档时 docs，不查询复用', async () => {
  const api = okApi()
  const result = await plan(pushInput(fakeGit({ changed: ['docs/a.md'] }), api))
  assert.equal(result.mode, 'docs')
  assert.deepEqual(api.calls, [])
})

test('plan：项目追加文档目录，按字面目录前缀匹配', async () => {
  const input = (changed) =>
    pushInput({ ...fakeGit({ changed }), readDocsPathsConfig: () => '["doc/"]' }, fakeApi(), {
      ref: 'refs/heads/feat',
    })

  assert.equal((await plan(input(['doc/handbook/readme.txt', 'docs/readme.md']))).mode, 'docs')
  for (const path of [
    'doc',
    'doc-assets/readme.txt',
    ' doc/readme.txt',
    '.github/ci-docs-paths.json',
  ])
    assert.equal((await plan(input([path]))).mode, 'full', path)
})

test('plan：忽略受保护的目录并给出警告，其余目录仍生效', async () => {
  const protectedDirs = ['apps/web/', 'packages/', 'scripts/ci/', 'deploy/', '.github/']
  const readDocsPathsConfig = () => JSON.stringify([...protectedDirs, 'doc/'])
  const input = (path) =>
    pushInput({ ...fakeGit({ changed: [path] }), readDocsPathsConfig }, fakeApi(), {
      ref: 'refs/heads/feat',
    })
  const warnings = []
  const docs = await plan({
    ...input('doc/readme.txt'),
    onWarning: (warning) => warnings.push(warning),
  })
  assert.equal(docs.mode, 'docs')
  assert.equal(warnings.length, protectedDirs.length)
  for (const [i, dir] of protectedDirs.entries()) {
    assert.ok(warnings[i].includes(dir))
    assert.equal((await plan(input(`${dir}readme.md`))).mode, 'full', dir)
  }
})

test('plan：配置无效或无法读取时全量运行，main 不查询复用', async () => {
  const api = okApi()
  const readError = () => {
    throw new Error('无法读取 .github/ci-docs-paths.json（EACCES）')
  }
  const invalidConfigs = [
    '{',
    '{}',
    '[1]',
    ...['/', 'doc', '/doc/', './doc/', 'a/../doc/', 'doc//', 'doc/*/', 'C:\\doc\\'].map((dir) =>
      JSON.stringify([dir]),
    ),
  ]
  const git = fakeGit({ changed: ['docs/readme.md'] })
  const readers = [...invalidConfigs.map((contents) => () => contents), readError]
  for (const readDocsPathsConfig of readers) {
    const result = await plan(pushInput({ ...git, readDocsPathsConfig }, api))
    assert.equal(result.mode, 'full', result.reason)
    assert.match(result.reason, /\.github\/ci-docs-paths\.json/)
  }
  assert.deepEqual(api.calls, [])
})

test('plan：非 main 的 push 不复用', async () => {
  const result = await plan(
    pushInput(fakeGit({ changed: ['apps/web/src/a.ts'] }), okApi(), { ref: 'refs/heads/feat' }),
  )
  assert.equal(result.mode, 'full')
})

test('plan：无法确定 diff 或出错时回退 full', async (t) => {
  const code = ['apps/web/src/a.ts']
  const docs = ['docs/a.md']
  const cases = {
    新分支: pushInput(fakeGit({ changed: docs }), okApi(), { before: sha('0') }),
    缺少before: pushInput(fakeGit({ changed: docs }), okApi(), { before: undefined }),
    强推: pushInput(fakeGit({ changed: docs, ancestor: false })),
    before不存在: pushInput(fakeGit({ changed: docs, exists: false })),
    // 空变更不算文档；没有可复用的证据时全量
    空变更: pushInput(fakeGit({ changed: [] }), fakeApi()),
    手动触发: pushInput(fakeGit({ changed: docs }), okApi(), { event: 'workflow_dispatch' }),
    API失败: pushInput(fakeGit({ changed: code }), fakeApi({ fail: 'runs', pulls: [mergedPr()] })),
    git失败: pushInput({
      ...fakeGit({ changed: code }),
      changed: () => {
        throw new Error('bad object')
      },
    }),
  }
  for (const [name, input] of Object.entries(cases))
    await t.test(name, async () => {
      const result = await plan(input)
      assert.equal(result.mode, 'full', result.reason)
    })
  await t.test('取树失败时 tree 为空', async () => {
    const result = await plan(
      pushInput({
        ...fakeGit(),
        tree: () => {
          throw new Error('no tree')
        },
      }),
    )
    assert.deepEqual([result.mode, result.tree], ['full', ''])
  })
})

// Node 目标（node-web / node-jobs / node-build）何时运行：docs/ci.md §2
const IMAGES_YML = `on:
  pull_request:
    paths: &image-paths
      - 'deploy/selfhost/**'
      - 'apps/*/package.json'
      - '!**/*.md'
`
const labeledPr = (changed, readImagePathsWorkflow = () => IMAGES_YML) =>
  plan({
    event: 'pull_request',
    ref: 'refs/pull/7/merge',
    sha: MERGE,
    prHead: HEAD,
    repo: REPO,
    prLabels: [READY_LABEL],
    git: { ...fakeGit({ parents: { [MERGE]: [BASE, HEAD] }, changed }), readImagePathsWorkflow },
    api: fakeApi(),
  })

test('plan：PR 整套检查只在改动命中 Selfhost images 路径表时跑 Node 目标', async () => {
  for (const [changed, node] of [
    [['apps/web/src/a.ts'], false],
    [['apps/web/src/a.ts', 'deploy/selfhost/compose.yaml'], true],
    [['apps/jobs/package.json'], true],
    [['deploy/selfhost/README.md', 'apps/web/src/a.ts'], false],
  ]) {
    const result = await labeledPr(changed)
    assert.deepEqual([result.mode, result.node], ['full', node], changed.join(','))
  }
})

test('plan：读不到路径表时 PR 整套检查照跑 Node 目标', async () => {
  for (const reader of [
    () => undefined,
    () => 'on: push\n',
    () => {
      throw new Error('EACCES')
    },
  ])
    assert.equal((await labeledPr(['apps/web/src/a.ts'], reader)).node, true)
})

test('plan：PR 快检查、PR 只改文档不跑 Node 目标', async () => {
  const git = fakeGit({ parents: { [MERGE]: [BASE, HEAD] }, changed: ['deploy/selfhost/x.py'] })
  const fast = await plan({
    event: 'pull_request',
    ref: 'refs/pull/7/merge',
    sha: MERGE,
    prHead: HEAD,
    repo: REPO,
    git: { ...git, readImagePathsWorkflow: () => IMAGES_YML },
    api: fakeApi(),
  })
  assert.deepEqual([fast.mode, fast.node], ['fast', false])
  const docs = await labeledPr(['docs/a.md'])
  assert.deepEqual([docs.mode, docs.node], ['docs', false])
})

test('plan：main push 一律跑 Node 目标，不看路径、文档或复用', async () => {
  const code = fakeGit({ changed: ['apps/web/src/a.ts'] })
  const reuse = await plan(pushInput(code))
  assert.deepEqual([reuse.mode, reuse.node], ['reuse', true])
  const full = await plan(pushInput(code, fakeApi()))
  assert.deepEqual([full.mode, full.node], ['full', true])
  const docs = await plan(pushInput(fakeGit({ changed: ['docs/a.md'] })))
  assert.deepEqual([docs.mode, docs.node], ['docs', true])
})

test('plan：手动运行跑全部 job，含 Node 目标', async () => {
  const api = okApi()
  const result = await plan(
    pushInput(fakeGit({ changed: ['docs/a.md'] }), api, { event: 'workflow_dispatch' }),
  )
  assert.deepEqual([result.mode, result.node], ['full', true])
  assert.match(result.reason, /手动/)
  assert.deepEqual(api.calls, [])
})

test('pullRequestPaths：按 YAML 语义读路径表，空行、低缩进注释、引号都不截断', async () => {
  const text = `on:
  pull_request:
    types: [labeled]
    # 缩进更浅的注释
    paths: &image-paths
      - 'a/**'

# 顶格注释
      - "deploy/selfhost/**"
  # 中等缩进注释
      - b.json  # 行尾注释
      - 'it''s'
      - '!**/*.md'
  push:
    paths: *image-paths
`
  assert.deepEqual(await pullRequestPaths(text), [
    'a/**',
    'deploy/selfhost/**',
    'b.json',
    "it's",
    '!**/*.md',
  ])
})

test('pullRequestPaths：不是非空纯字符串列表或解析失败时返回 null', async () => {
  for (const bad of [
    undefined,
    'on: push\n',
    'on:\n  pull_request:\n    paths: []\n',
    'on:\n  pull_request:\n    paths:\n      - a/**\n      - key: value\n',
    'on:\n  pull_request:\n    paths:\n      - a/**\n      - 1\n',
    'on:\n  pull_request:\n    paths: deploy/**\n',
    'on: [\n',
  ])
    assert.equal(await pullRequestPaths(bad), null, String(bad))
})

test('plan：读不全路径表时照跑 Node 目标；双引号条目照常匹配', async () => {
  const quoted = IMAGES_YML.replace("'deploy/selfhost/**'", '"deploy/selfhost/**"')
  assert.equal((await labeledPr(['deploy/selfhost/x.py'], () => quoted)).node, true)
  assert.equal((await labeledPr(['apps/web/src/a.ts'], () => quoted)).node, false)
  const mapping = IMAGES_YML.replace("- 'apps/*/package.json'", '- key: value')
  assert.equal((await labeledPr(['apps/web/src/a.ts'], () => mapping)).node, true)
})

test('plan：用仓库里真实的路径表，只改 pnpm-lock.yaml 的带标签 PR 跑 Node 目标', async () => {
  const real = localGit.readImagePathsWorkflow
  assert.equal((await labeledPr(['pnpm-lock.yaml'], real)).node, true)
  assert.equal((await labeledPr(['apps/web/src/a.ts'], real)).node, false)
})

test('localGit 读到仓库里的 Selfhost images 路径表', async () => {
  assert.ok((await pullRequestPaths(localGit.readImagePathsWorkflow()))?.includes('pnpm-lock.yaml'))
})

// 仓库有没有 Node 目标：按 YAML 语义读 ci.yml 的 jobs，确认没有才不提 Node 目标
const CI_WITH_NODE = `jobs:
  lint:
    runs-on: ubuntu-latest
  node-web: # 行尾注释
    needs: lint
`
const CI_WITHOUT_NODE = `on: push
jobs:
  lint: # 行尾注释
    runs-on: ubuntu-latest
    steps:
      - run: echo node-web node-jobs node-build
  "unit": {}
  build:
`

test('hasNodeJobs：行尾注释、引号键、流式写法、空值都认得出 Node 目标', async () => {
  for (const text of [
    CI_WITH_NODE,
    'jobs:\n  "node-jobs":\n    runs-on: x\n',
    "jobs:\n  'node-build': {}\n",
    'jobs: { lint: {}, node-web: {} }\n',
    'jobs:\n    lint:\n    node-web:\n',
    'jobs:\n  "node\\x2dweb": {}\n',
  ])
    assert.equal(await hasNodeJobs(text), true, text)
  assert.equal(await hasNodeJobs(CI_WITHOUT_NODE), false)
})

test('hasNodeJobs：读不到、解析失败或 jobs 形状不对时按有处理', async () => {
  for (const text of [
    undefined,
    'on: push\n',
    'jobs: [\n',
    'jobs:\n',
    'jobs: {}\n',
    'jobs:\n  - lint\n',
    'jobs: lint\n',
    'jobs:\n  lint: {}\n  lint: {}\n',
  ])
    assert.equal(await hasNodeJobs(text), true, String(text))
})

const labeledPrWithCi = (ci, readImagePathsWorkflow) =>
  plan({
    event: 'pull_request',
    ref: 'refs/pull/7/merge',
    sha: MERGE,
    prHead: HEAD,
    repo: REPO,
    prLabels: [READY_LABEL],
    git: {
      ...fakeGit({ parents: { [MERGE]: [BASE, HEAD] }, changed: ['apps/web/src/a.ts'] }),
      readImagePathsWorkflow,
      readCiWorkflow: () => ci,
    },
    api: fakeApi(),
  })

test('plan：带标签 PR 有 Node 目标时照旧按路径表说明和决定', async () => {
  const hit = await labeledPrWithCi(CI_WITH_NODE, () => undefined)
  assert.deepEqual([hit.mode, hit.node], ['full', true])
  assert.equal(
    hit.reason,
    `已打「${READY_LABEL}」标签，跑合并前整套检查；读不全 .github/workflows/selfhost-images.yml 的路径表，照跑 Node 目标`,
  )
  const miss = await labeledPrWithCi(CI_WITH_NODE, () => IMAGES_YML)
  assert.deepEqual([miss.mode, miss.node], ['full', false])
  assert.match(miss.reason, /跳过 Node 目标$/)
})

test('plan：带标签 PR 没有 Node 目标时跑整套检查，说明不提 Node 目标、不读路径表', async () => {
  let read = 0
  const result = await labeledPrWithCi(CI_WITHOUT_NODE, () => {
    read++
    return undefined
  })
  assert.deepEqual([result.mode, result.node], ['full', false])
  assert.equal(result.reason, `已打「${READY_LABEL}」标签，跑合并前整套检查`)
  assert.equal(read, 0)
})

test('plan：main push 在没有 Node 目标的仓库输出 node=false，模式不变', async () => {
  const git = (ci) => ({ ...fakeGit({ changed: ['apps/web/src/a.ts'] }), readCiWorkflow: () => ci })
  const without = await plan(pushInput(git(CI_WITHOUT_NODE)))
  assert.deepEqual([without.mode, without.node], ['reuse', false])
  const withNode = await plan(pushInput(git(CI_WITH_NODE)))
  assert.deepEqual([withNode.mode, withNode.node], ['reuse', true])
})

test('localGit 读到仓库里的 ci.yml，模板有 Node 目标', async () => {
  assert.equal(await hasNodeJobs(localGit.readCiWorkflow()), true)
})
