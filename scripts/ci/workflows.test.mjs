// workflow 守卫（docs/ci.md §4、§5、§8、§9）：公开仓库不得把任务派到自建执行机，
// 「可以合并」标签字面量与 plan.mjs 一致，Node 目标与 Selfhost 两项只在规则允许时运行，
// 部署排队不丢运行，路径过滤覆盖任务直接读取的文件。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { stagingPresence } from '../production/staging-presence.mjs'
import { IMAGE_PATHS_WORKFLOW, matchesPaths, NODE_JOBS, READY_LABEL } from './plan.mjs'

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
    assert.ok(refuse !== -1 && refuse < checkout, `${name}：检出前要拒绝手动以外的触发`)
    assert.ok(
      onMain !== -1 && onMain < firstLocal,
      `${name}：运行本地 action 前要核对提交在 main 上`,
    )
    assert.doesNotMatch(text, /secrets[.:]/, `${name}：不读取 secrets`)
  }
})

const LABEL_GATED = ['ci.yml', 'selfhost-images.yml', 'selfhost-features.yml']

test('标签字面量与 plan.mjs 的 READY_LABEL 一致', () => {
  for (const name of LABEL_GATED) {
    if (!existsSync(join(WORKFLOWS, name))) continue
    const text = workflow(name)
    const labels = [
      ...text.matchAll(/github\.event\.label\.name [!=]= '([^']*)'/g),
      ...text.matchAll(/contains\(github\.event\.pull_request\.labels\.\*\.name, '([^']*)'\)/g),
    ].map((m) => m[1])
    assert.ok(labels.length >= 3, name)
    for (const label of labels) assert.equal(label, READY_LABEL, `改标签名时同步 ${name}`)
  }
})

/** 顶层 job 的块文本 */
function jobBlock(text, id) {
  return new RegExp(`^ {2}${id}:\\n((?: {4}.*\\n|\\n)+)`, 'm').exec(text)?.[1] ?? ''
}

/** ci.yml 实际有哪些 Node 目标 job，与 changes 作业 plan 步骤声明的 CI_NODE_JOBS（按 YAML 语义解析，锚点、注释、引号都按规范） */
function nodeJobsOf(text) {
  const jobs = parse(text, { merge: true })?.jobs
  assert.ok(jobs && typeof jobs === 'object' && !Array.isArray(jobs), 'ci.yml 要有 jobs 映射')
  const plan = jobs.changes?.steps?.find((step) => step?.id === 'plan')
  return {
    actual: NODE_JOBS.filter((id) => Object.hasOwn(jobs, id)),
    declared: plan?.env?.CI_NODE_JOBS,
  }
}

/** 声明只与实际存在的 Node 目标 job 比较；不一致时报错直接给出应写的值 */
function assertNodeJobsDeclared(text) {
  const { actual, declared } = nodeJobsOf(text)
  const expected = actual.length ? actual.join(' ') : "''"
  const fix = `ci.yml：changes 作业 plan 步骤的 env 应写 CI_NODE_JOBS: ${expected}（按 ci.yml 实际存在的 Node 目标作业；声明不对时 plan.mjs 的 node 输出与说明会错）`
  assert.equal(typeof declared, 'string', fix)
  assert.deepEqual(
    declared
      .split(/[\s,]+/)
      .filter(Boolean)
      .sort(),
    [...actual].sort(),
    fix,
  )
  return actual
}

/** Node 目标的运行规则：只检查 ci.yml 里实际存在的 Node 目标作业（衍生项目可以全部删掉） */
function assertNodeJobRules(text) {
  const actual = assertNodeJobsDeclared(text)
  assert.match(jobBlock(text, 'changes'), /node: \$\{\{ steps\.plan\.outputs\.node \}\}/)
  // 有 Node 目标时，带标签的 PR 要用根依赖 yaml 解析路径表，changes 必须在这类运行里装依赖
  if (actual.length > 0)
    assert.match(
      jobBlock(text, 'changes'),
      /- if: github\.event_name == 'pull_request' && contains\(github\.event\.pull_request\.labels\.\*\.name, '[^']+'\)\n {8}uses: \.\/\.github\/actions\/setup-workspace/,
      'changes：带「可以合并」的 PR 要装依赖（plan.mjs 用 yaml 解析 Selfhost images 路径表）',
    )
  for (const id of actual)
    assert.match(
      jobBlock(text, id),
      /^ {4}if: needs\.changes\.outputs\.node == 'true'$/m,
      `${id}：何时运行由 plan.mjs 的 node 输出决定（docs/ci.md §2）`,
    )
  const tested = jobBlock(text, 'tested')
  for (const id of actual)
    assert.match(tested, new RegExp(`needs: \\[.*\\b${id}\\b`), `tested：要等 ${id}`)
  assert.match(
    tested,
    /if: \$\{\{ !failure\(\) && !cancelled\(\) && needs\.changes\.outputs\.mode == 'full' \}\}/,
    'tested：Node 目标按规则跳过时仍要记录被测树，不能用默认的 success()',
  )
  return actual
}

/** 删掉指定的 Node 目标作业及其在 needs 里的引用（由仓库 ci.yml 得到衍生项目形态） */
function withoutJobs(text, ids) {
  let out = text
  for (const id of ids) {
    out = out.replace(new RegExp(`^ {2}${id}:\\n(?: {4}.*\\n|\\n)+`, 'm'), '')
    out = out.replace(new RegExp(`, ${id}\\b`, 'g'), '')
  }
  return out
}

test('ci.yml 的 Node 目标按 plan 的 node 输出运行，tested 不因它们跳过而跳过', () => {
  const text = workflow('ci.yml')
  assert.ok(text.includes('jobs:'), '读到的 ci.yml 不能为空')
  assertNodeJobRules(text)
  assert.equal(IMAGE_PATHS_WORKFLOW, '.github/workflows/selfhost-images.yml')
})

test('删掉 Node 目标作业的完整 ci.yml：清空 CI_NODE_JOBS 前报错并给出正确写法，清空后通过', () => {
  const real = workflow('ci.yml')
  const derived = withoutJobs(real, NODE_JOBS)
  assert.deepEqual(nodeJobsOf(derived).actual, [], '夹具里不能再有 Node 目标作业')
  assert.throws(() => assertNodeJobRules(derived), /应写 CI_NODE_JOBS: ''/)
  const cleared = derived.replace(/^( +CI_NODE_JOBS:).*$/m, "$1 ''")
  assert.notEqual(cleared, derived)
  assert.deepEqual(assertNodeJobRules(cleared), [])
  // 只删了一个作业：报错给出剩下的两项
  assert.throws(
    () => assertNodeJobRules(withoutJobs(real, ['node-build'])),
    /应写 CI_NODE_JOBS: node-web node-jobs（/,
  )
})

test('CI_NODE_JOBS 一致性检查：衍生项目形态、锚点、行尾注释与引号键都判得对', () => {
  const changes = (declared) => `  changes:
    steps:
      - id: plan
        env:
          CI_NODE_JOBS: ${declared}
        run: node scripts/ci/plan.mjs
`
  // 衍生项目删掉了 Node 目标：声明为空才通过
  const derived = `jobs:\n${changes("''")}  lint: # 行尾注释\n    steps:\n      - run: echo node-web\n`
  assert.deepEqual(assertNodeJobsDeclared(derived), [])
  assert.throws(() => assertNodeJobsDeclared(derived.replace("''", 'node-web')), /CI_NODE_JOBS/)
  // 锚点与合并键：job 由别名展开也算实际存在
  const anchored = `x-node: &node\n  runs-on: ubuntu-latest\njobs:\n${changes('node-web node-jobs')}  "node-web": # 注释\n    <<: *node\n  'node-jobs': *node\n`
  assert.deepEqual(assertNodeJobsDeclared(anchored), ['node-web', 'node-jobs'])
  assert.throws(
    () => assertNodeJobsDeclared(anchored.replace('node-web node-jobs', "''")),
    /CI_NODE_JOBS/,
  )
  // 声明本身用锚点引用
  const aliasDecl = `x-ids: &ids node-web\njobs:\n${changes('*ids')}  node-web: {}\n`
  assert.deepEqual(assertNodeJobsDeclared(aliasDecl), ['node-web'])
  // 没有声明
  assert.throws(
    () => assertNodeJobsDeclared('jobs:\n  changes:\n    steps:\n      - id: plan\n'),
    /应写 CI_NODE_JOBS: ''/,
  )
})

test('Selfhost images 与 disabled features 在 PR 上只随「可以合并」标签运行', () => {
  for (const name of ['selfhost-images.yml', 'selfhost-features.yml']) {
    if (!existsSync(join(WORKFLOWS, name))) continue
    const text = workflow(name)
    assert.match(
      text,
      /^ {2}pull_request:\n(?: {4}#.*\n)* {4}types: \[opened, synchronize, reopened, labeled\]$/m,
      `${name}：PR 触发与 ci.yml 相同（标签之后的推送照常运行）`,
    )
    const jobs = [...text.slice(text.indexOf('\njobs:\n')).matchAll(/^ {2}([\w-]+):\n/gm)].map(
      (m) => m[1],
    )
    assert.ok(jobs.length > 0, name)
    for (const id of jobs)
      assert.match(
        jobBlock(text, id),
        /github\.event_name != 'pull_request' \|\|\s+\(contains\(github\.event\.pull_request\.labels\.\*\.name, '[^']+'\) &&\s+\(github\.event\.action != 'labeled' \|\| github\.event\.label\.name == '[^']+'\)\)/,
        `${name} 的 ${id}：PR 上只在带「${READY_LABEL}」标签时运行，其他标签事件跳过（docs/ci.md §5）`,
      )
    const block = /^concurrency:\n((?: {2}.*\n)+)/m.exec(text)?.[1] ?? ''
    assert.match(
      block,
      /github\.event\.action != 'labeled' \|\| github\.event\.label\.name == /,
      `${name}：其他标签事件不取消正在跑的运行`,
    )
  }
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

test('预发配置完整或完全没有；模板仓库必须带预发', () => {
  // 与发布门禁同一个判断（stagingPresence）：工作流与两份 env.staging 只删一部分时直接报错
  const hasStaging = stagingPresence(ROOT)
  // 只有模板本身（带发版脚本）必须有预发；新生成的衍生项目不带预发（drop-derived-staging D1）
  if (!existsSync(join(ROOT, 'scripts/template-release.mjs'))) return
  assert.ok(
    hasStaging,
    '模板必须保留预发（deploy-staging.yml 与 web / jobs 的 env.staging）：正式发布与模板发版门槛以它判断是否要求预发成功。衍生项目才可以没有预发',
  )
})

/**
 * 预发与生产的发布步骤（docs/ci.md §9、design add-front-worker §5）。步骤名、先后与命令都是固定约定，逐字比对：
 * 不解析 Bash 参数，任何改写（换路径、加重复参数、|| true）都和约定对不上。改约定时改这里并同步 workflow 与 docs/ci.md。
 * 主 Worker 与前置谁先由 deploy-web.mjs 决定，两种顺序在 scripts/deploy/release-workflow.test.mjs 里用工作流的命令实跑。
 */
const CLOUDFLARE_CREDENTIALS = {
  CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}',
  CLOUDFLARE_ACCOUNT_ID: '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}',
}
const JOBS_UPLOAD_OUTPUT = '${{ runner.temp }}/wrangler-jobs.ndjson'
const RELEASES = {
  'deploy-staging.yml': {
    env: 'staging',
    url: 'STAGING_URL',
    steps: [
      'Resolve deployment resources',
      'Check domains and Worker placement',
      'Build jobs',
      'Build web',
      'Check built Workers',
      'Migrate staging database',
      'Deploy built jobs',
      'Deploy built web and front',
      'Verify active Worker versions',
      'Check site isolation',
      'Smoke test staging',
    ],
  },
  'deploy-production.yml': {
    env: 'production',
    url: 'PRODUCTION_URL',
    steps: [
      'Check production domain',
      'Resolve deployment resources (lookup only)',
      'Check domains and Worker placement',
      'Build jobs',
      'Build web',
      'Check built Workers',
      'Migrate production database',
      'Deploy built jobs',
      'Deploy built web and front',
      'Verify active Worker versions',
      'Check site isolation',
      'Read-only smoke test production',
    ],
  },
}
/** 四个发布命令：脚本取自发布工具的检出，都以 --root 指向目标提交 */
const releaseCommands = ({ env, url }) => ({
  'Check domains and Worker placement': `node "$RELEASE_TOOLS/../deploy/deploy-web.mjs" check --env ${env} --url "$${url}" --root "$GITHUB_WORKSPACE"`,
  'Check built Workers': `node "$RELEASE_TOOLS/../deploy/deploy-web.mjs" check-build --env ${env} --url "$${url}" --root "$GITHUB_WORKSPACE"`,
  'Deploy built web and front': `node "$RELEASE_TOOLS/../deploy/deploy-web.mjs" deploy --env ${env} --url "$${url}" --sha "$DEPLOY_SHA" --output-dir "$RUNNER_TEMP" --root "$GITHUB_WORKSPACE"`,
  'Verify active Worker versions': `node "$RELEASE_TOOLS/../deploy/verify-activation.mjs" --jobs "$RUNNER_TEMP/wrangler-jobs.ndjson" --web "$RUNNER_TEMP/wrangler-web.ndjson" --front "$RUNNER_TEMP/wrangler-front.ndjson" --limiter "$RUNNER_TEMP/wrangler-limiter.ndjson" --health "$${url}/api/health" --sha "$DEPLOY_SHA" --web-config apps/web/dist/server/wrangler.json --root "$GITHUB_WORKSPACE"`,
})

const BUILT = 'Check built Workers'

function releaseProblems(name, doc) {
  const release = RELEASES[name]
  const job = doc?.jobs?.deploy
  const steps = job?.steps ?? []
  const problems = []
  const indexes = release.steps.map((title) => {
    const found = steps.flatMap((step, index) => (step.name === title ? [index] : []))
    if (found.length !== 1) problems.push(`${name}：步骤「${title}」要恰好有一个`)
    return found[0]
  })
  if (problems.length) return problems
  if (indexes.some((index, at) => at > 0 && index < indexes[at - 1]))
    problems.push(`${name}：发布步骤要按这个顺序：${release.steps.join(' → ')}`)
  const swallowed = (value) => value !== undefined && value !== false
  if (swallowed(job['continue-on-error']))
    problems.push(`${name}：deploy job 不得 continue-on-error`)
  for (const index of indexes) {
    const step = steps[index]
    if (step.if !== undefined)
      problems.push(`${name}：「${step.name}」不得带 if（现为 ${step.if}）`)
    if (swallowed(step['continue-on-error']))
      problems.push(`${name}：「${step.name}」不得 continue-on-error，失败必须停止发布`)
  }
  const find = (title) => steps[indexes[release.steps.indexOf(title)]]
  for (const [title, command] of Object.entries(releaseCommands(release))) {
    const step = find(title)
    if (String(step.run ?? '').trim() !== command)
      problems.push(`${name}：「${title}」的命令要逐字写成：${command}`)
    // 产物核对不联网，不给令牌
    for (const [key, value] of Object.entries(CLOUDFLARE_CREDENTIALS))
      if (title === BUILT && key === 'CLOUDFLARE_API_TOKEN') {
        if (step.env?.[key] !== undefined)
          problems.push(`${name}：「${title}」的 env 不要写 ${key}`)
      } else if (step.env?.[key] !== value)
        problems.push(`${name}：「${title}」的 env 要写 ${key}: ${value}`)
  }
  const output = find('Deploy built jobs').env?.WRANGLER_OUTPUT_FILE_PATH
  if (output !== JOBS_UPLOAD_OUTPUT)
    problems.push(
      `${name}：Deploy built jobs 的 WRANGLER_OUTPUT_FILE_PATH 要写成 ${JOBS_UPLOAD_OUTPUT}（现为 ${output}）`,
    )
  // web 与前置只能由 deploy-web.mjs 部署：单独一步 wrangler deploy 会绕过归属核对与先后顺序
  // 不写包的作用域：衍生项目会改名
  for (const step of steps)
    if (/\/web exec wrangler deploy/.test(step.run ?? ''))
      problems.push(`${name}：「${step.name}」直接部署 web，改由「Deploy built web and front」部署`)
  return problems
}

/** 仓库带哪几个发布工作流：衍生项目可以不带预发，自托管项目两个都没有 */
const releaseWorkflows = Object.keys(RELEASES).filter((name) => existsSync(join(WORKFLOWS, name)))

test('发布步骤的先后与命令：迁移前先核对，jobs 之后才部署 web 与前置，核对后才冒烟', () => {
  for (const name of releaseWorkflows)
    assert.deepEqual(releaseProblems(name, parse(workflow(name))), [], '（docs/ci.md §9）')
})

test('发布步骤守卫：删步骤、换顺序、跳过、吞掉失败、改命令、单独部署 web 都会报出', () => {
  for (const name of releaseWorkflows) {
    const migrate = RELEASES[name].steps.find((title) => title.startsWith('Migrate'))
    const mutate = (change) => {
      const doc = parse(workflow(name))
      const steps = doc.jobs.deploy.steps
      const index = (title) => steps.findIndex((step) => step.name === title)
      change({ doc, steps, index, step: (title) => steps[index(title)] })
      return releaseProblems(name, doc).join('\n')
    }
    const move = (title, before) => (ctx) => {
      const [step] = ctx.steps.splice(ctx.index(title), 1)
      ctx.steps.splice(ctx.index(before), 0, step)
    }
    const CHECK = 'Check domains and Worker placement'
    const DEPLOY = 'Deploy built web and front'
    const VERIFY = 'Verify active Worker versions'
    const cases = [
      ...[CHECK, BUILT, DEPLOY, VERIFY].flatMap((title) => [
        [(ctx) => ctx.steps.splice(ctx.index(title), 1), /要恰好有一个/],
        [(ctx) => ctx.steps.push({ ...ctx.step(title) }), /要恰好有一个/],
        [
          (ctx) => {
            ctx.step(title).if = 'always()'
          },
          /不得带 if/,
        ],
        [
          (ctx) => {
            ctx.step(title)['continue-on-error'] = true
          },
          /不得 continue-on-error/,
        ],
        [
          (ctx) => {
            ctx.step(title).run += ' || true'
          },
          /命令要逐字写成/,
        ],
        [
          (ctx) => {
            ctx.step(title).run = ctx.step(title).run.replace(' --root "$GITHUB_WORKSPACE"', '')
          },
          /命令要逐字写成/,
        ],
        [
          (ctx) => {
            delete ctx.step(title).env.CLOUDFLARE_ACCOUNT_ID
          },
          /env 要写 CLOUDFLARE_ACCOUNT_ID/,
        ],
      ]),
      [
        (ctx) => {
          ctx.doc.jobs.deploy['continue-on-error'] = true
        },
        /deploy job 不得 continue-on-error/,
      ],
      [
        (ctx) => {
          ctx.step(migrate).if = 'always()'
        },
        /不得带 if/,
      ],
      [
        (ctx) => {
          delete ctx.step(CHECK).env.CLOUDFLARE_API_TOKEN
        },
        /env 要写 CLOUDFLARE_API_TOKEN/,
      ],
      [
        (ctx) => {
          ctx.step(BUILT).env.CLOUDFLARE_API_TOKEN = 'x'
        },
        /env 不要写 CLOUDFLARE_API_TOKEN/,
      ],
      // 迁移之后才核对产物或域名、jobs 之前就部署 web、冒烟之后才核对版本
      [move(migrate, BUILT), /发布步骤要按这个顺序/],
      [move(migrate, CHECK), /发布步骤要按这个顺序/],
      [move(DEPLOY, 'Deploy built jobs'), /发布步骤要按这个顺序/],
      [move('Check site isolation', VERIFY), /发布步骤要按这个顺序/],
      [
        (ctx) => {
          ctx.step(VERIFY).run = ctx.step(VERIFY).run.replace('wrangler-front', 'wrangler-web')
        },
        /命令要逐字写成/,
      ],
      [
        (ctx) => {
          ctx.step('Deploy built jobs').env.WRANGLER_OUTPUT_FILE_PATH =
            '${{ runner.temp }}/wrangler-web.ndjson'
        },
        /WRANGLER_OUTPUT_FILE_PATH 要写成/,
      ],
      [
        (ctx) =>
          ctx.steps.push({
            name: 'Deploy web again',
            run: 'pnpm --filter @saas/web exec wrangler deploy --config dist/server/wrangler.json',
          }),
        /「Deploy web again」直接部署 web/,
      ],
    ]
    for (const [change, expected] of cases) assert.match(mutate(change), expected, name)
  }
})

test('迁移兼容门禁：预发与生产每次发布都跑，在改动任何东西之前，只用迁移库连接', () => {
  for (const name of releaseWorkflows) {
    const environment = RELEASES[name].env
    const { steps } = parse(workflow(name)).jobs.deploy
    const index = steps.findIndex((step) => /check-rollback\.mjs/.test(step.run ?? ''))
    const gate = steps[index]
    assert.equal(gate?.run, 'node "$RELEASE_TOOLS/check-rollback.mjs"', name)
    assert.equal(
      gate.if,
      undefined,
      '不按触发方式跳过：重跑旧的自动发布、向旧提交打标签也会部署旧代码',
    )
    assert.equal(gate['continue-on-error'], undefined)
    assert.deepEqual(gate.env, {
      MIGRATION_DATABASE_URL: `\${{ secrets.${environment.toUpperCase()}_MIGRATION_DATABASE_URL }}`,
    })
    const install = steps.findIndex((step) => /^pnpm install/.test(step.run ?? ''))
    const cloudflare = steps.findIndex((step) => step.env?.CLOUDFLARE_API_TOKEN)
    const migrate = steps.find((step) => step.name === `Migrate ${environment} database`)
    assert.ok(
      install < index && index < cloudflare,
      `${name}：门禁要用已安装的数据库驱动，并在第一个能改动线上资源的步骤之前`,
    )
    assert.equal(migrate.env.MIGRATION_DATABASE_URL, gate.env.MIGRATION_DATABASE_URL)
  }
})

test('预发手动指定旧提交：检出、版本号、Sentry、健康核对与冒烟用同一个目标，先过门禁', {
  skip: !existsSync(join(WORKFLOWS, 'deploy-staging.yml')) && '仓库不带预发',
}, () => {
  const text = workflow('deploy-staging.yml')
  const doc = parse(text)
  const TARGET = '${{ github.event.workflow_run.head_sha || inputs.sha || github.sha }}'
  const { inputs } = doc.on.workflow_dispatch
  assert.equal(inputs.sha.required, false, '留空就是 main 当前提交')
  const { env, steps } = doc.jobs.deploy
  assert.equal(env.DEPLOY_SHA, TARGET)
  const checkouts = steps.filter((step) => step.uses?.startsWith('actions/checkout'))
  assert.deepEqual(
    checkouts.map((step) => step.with.ref),
    [TARGET, 'main'],
    '网站取目标提交，发布工具取 main',
  )
  // 运行标题、DEPLOY_SHA 与检出用逐字相同的表达式：正式发布的门禁只认标题里的目标，任何触发方式都要写
  assert.equal(doc['run-name'], `Deploy staging target ${TARGET}`)
  // 目标只在这三处算出来，其余步骤一律用 DEPLOY_SHA
  assert.equal(text.match(/github\.sha/g).length, 3)
  // 先验证格式再检出；检出后 HEAD 必须就是目标，填成标签对象的编号会在这里停下
  assert.equal(steps[0].name, 'Require a full commit SHA')
  assert.match(steps[1].uses, /^actions\/checkout/)
  assert.equal(steps[2].name, 'Confirm the checkout is the target commit')
  for (const step of [steps[0], steps[2]])
    assert.deepEqual([step.if, step['continue-on-error']], [undefined, undefined], step.name)
  const versions = steps.flatMap((step) =>
    ['APP_VERSION', 'SENTRY_RELEASE'].flatMap((key) => step.env?.[key] ?? []),
  )
  assert.deepEqual([...new Set(versions)], ['${{ env.DEPLOY_SHA }}'])
  assert.equal(
    steps.find((step) => step.name === 'Smoke test staging').env.APP_VERSION,
    versions[0],
  )
  const policy = steps.findIndex((step) =>
    /release-policy\.mjs" ci "\$DEPLOY_SHA"/.test(step.run ?? ''),
  )
  assert.ok(policy > 0 && policy < steps.findIndex((step) => /^pnpm /.test(step.run ?? '')))
})

test('自动预发不退回旧版本：线上已包含目标时跳过，手动、重跑、读不到线上版本时照常发布', {
  skip: !existsSync(join(WORKFLOWS, 'deploy-staging.yml')) && '仓库不带预发',
}, () => {
  const { order, deploy } = parse(workflow('deploy-staging.yml')).jobs
  assert.deepEqual(
    [deploy.needs, deploy.if, order.outputs.deploy],
    ['order', "needs.order.outputs.deploy == 'true'", '${{ steps.compare.outputs.deploy }}'],
  )
  const step = order.steps.find((item) => item.id === 'compare')
  assert.equal(
    order.env.AUTOMATIC,
    "${{ github.event_name == 'workflow_run' && github.run_attempt == 1 }}",
  )
  const root = mkdtempSync(join(tmpdir(), 'staging-order-'))
  try {
    const git = (...args) => {
      const { status, stdout, stderr } = spawnSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
        { cwd: root, encoding: 'utf8' },
      )
      assert.equal(status, 0, stderr)
      return stdout.trim()
    }
    const commit = (name) => {
      git('commit', '-q', '--allow-empty', '-m', name)
      return git('rev-parse', 'HEAD')
    }
    git('init', '-q')
    const [older, newer] = [commit('older'), commit('newer')]
    const decide = (target, live, automatic = 'true') => {
      const output = join(root, 'output')
      writeFileSync(output, '')
      writeFileSync(join(root, 'curl'), `#!/bin/sh\ncat <<'EOF'\n${live}\nEOF\n`, { mode: 0o755 })
      const { status, stderr } = spawnSync('bash', ['-e', '-c', step.run], {
        cwd: root,
        encoding: 'utf8',
        env: {
          PATH: `${root}:${process.env.PATH}`,
          AUTOMATIC: automatic,
          TARGET_SHA: target,
          STAGING_URL: 'https://s.example',
          GITHUB_OUTPUT: output,
        },
      })
      assert.equal(status, 0, stderr)
      return readFileSync(output, 'utf8').trim()
    }
    git('checkout', '-q', '-b', 'side')
    const side = commit('side')
    git('checkout', '-q', '--detach', newer)
    const health = (version, status = 'ok') => JSON.stringify({ status, version })
    assert.equal(decide(older, health(newer)), 'deploy=false')
    assert.equal(decide(older, health(newer, 'degraded')), 'deploy=false', '新版报错也不换回旧版')
    assert.equal(decide(older, health(side)), 'deploy=true', '线上是 main 之外的版本')
    assert.equal(decide(newer, health(older)), 'deploy=true')
    assert.equal(decide(newer, health(newer)), 'deploy=true')
    assert.equal(decide(older, health(newer), 'false'), 'deploy=true', '手动退回不拦')
    for (const live of ['', '<html>502</html>', health('dev'), health('f'.repeat(40))])
      assert.equal(decide(older, live), 'deploy=true', live)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('生产失败提示：没走到迁移不提示；首次上线只提示重跑，有可退版本时才给回退命令', () => {
  if (!existsSync(join(WORKFLOWS, 'deploy-production.yml'))) return
  const { steps } = parse(workflow('deploy-production.yml')).jobs.deploy
  const find = (name) => steps.find((step) => step.name === name)
  const hint = find('Rollback hint')
  assert.equal(find('Migrate production database').id, 'migrate')
  assert.equal(find('Check domains and Worker placement').id, 'domains')
  assert.equal(hint.if, "failure() && steps.migrate.outcome != 'skipped'")
  assert.deepEqual(hint.env, { FIRST_RELEASE: '${{ steps.domains.outputs.first_release }}' })
  const say = (FIRST_RELEASE) =>
    spawnSync('bash', ['-e', '-c', hint.run], { encoding: 'utf8', env: { FIRST_RELEASE } }).stdout
  assert.match(say('false'), /re-run this release[\s\S]*-f tag=<previous-tag>/)
  for (const first of ['true', '']) {
    assert.match(say(first), /re-run this release/)
    assert.doesNotMatch(say(first), /previous-tag/)
  }
})

test('定价页价格检查：全部发布之后单独一个任务，取目标提交的脚本；旧提交没有它时写明跳过', () => {
  for (const [name, { url }] of Object.entries(RELEASES)) {
    if (!existsSync(join(WORKFLOWS, name))) continue
    const { deploy, pricing } = parse(workflow(name)).jobs
    assert.ok([pricing.needs].flat().includes('deploy'), `${name}：要排在全部程序发布之后`)
    // 单独重跑这一个任务时不会重新发布，也不用再审批
    assert.deepEqual(
      [pricing.if, pricing['continue-on-error'], pricing.environment],
      [undefined, undefined, undefined],
      name,
    )
    assert.equal(deploy.outputs.url, `\${{ env.${url} }}`, name)
    assert.match(pricing.steps[0].with.ref, /^\$\{\{ needs\.\w+\.outputs\.sha \}\}$/, name)
    assert.equal(pricing.steps[0].with['persist-credentials'], false, name)
    const step = pricing.steps.at(-1)
    assert.equal(step.env.TARGET_SHA, pricing.steps[0].with.ref, `${name}：要核对线上就是目标提交`)
    assert.deepEqual([step.if, step['continue-on-error']], [undefined, undefined], name)
    const root = mkdtempSync(join(tmpdir(), 'pricing-step-'))
    try {
      const go = () =>
        spawnSync('bash', ['-e', '-c', step.run], {
          cwd: root,
          encoding: 'utf8',
          env: { ...process.env, SITE_URL: 'https://s.example', TARGET_SHA: 'target' },
        })
      const old = go()
      assert.equal(old.status, 0, name)
      assert.match(old.stdout, /::notice::.*跳过/, name)
      mkdirSync(join(root, 'scripts/deploy'), { recursive: true })
      writeFileSync(
        join(root, 'scripts/deploy/check-pricing-html.mjs'),
        'console.log(...process.argv.slice(2))\nprocess.exitCode = 1\n',
      )
      const failed = go()
      assert.deepEqual([failed.status, failed.stdout.trim()], [1, 'https://s.example target'], name)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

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

test('Nightly：手动运行可从其他分支跑测试，定时、推送、巡检与开问题单只在 main', () => {
  const { jobs } = parse(workflow('nightly.yml'))
  const anyBranch = ['e2e-full', 'e2e-multi-tenant', 'create-project-verify']
  for (const [name, job] of Object.entries(jobs)) {
    const manual =
      /\(github\.event_name == 'workflow_dispatch' \|\| github\.ref == 'refs\/heads\/main'\) &&/
    if (anyBranch.includes(name)) assert.match(job.if, manual, name)
    else {
      assert.match(job.if, /github\.ref == 'refs\/heads\/main' &&/, name)
      assert.doesNotMatch(job.if, manual, name)
    }
  }
})

/** Node 构建的 Vite 配置、共用入口，以及它们直接引入的 apps/web/scripts 构建脚本；应用源码由 CI 的 Node 目标覆盖 */
function nodeBuildScripts() {
  const entries = ['apps/web/vite.node.config.ts', 'apps/web/scripts/vite-shared.ts']
  const direct = entries.flatMap((file) =>
    [...read(file).matchAll(/from\s*['"](\.[^'"]+)['"]/g)].map((m) =>
      relative(ROOT, resolve(dirname(join(ROOT, file)), m[1])).replaceAll('\\', '/'),
    ),
  )
  return [
    ...new Set([...entries, ...direct.filter((file) => file.startsWith('apps/web/scripts/'))]),
  ]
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
    'selfhost-images.yml': [
      'template.config.ts',
      'pnpm-lock.yaml',
      'package.json',
      ...(existsSync(join(ROOT, 'apps/web/vite.node.config.ts')) ? nodeBuildScripts() : []),
    ],
    'selfhost-deploy.yml': ['deploy/selfhost/deploy.py'],
  }
  for (const [name, files] of Object.entries(required)) {
    if (!existsSync(join(WORKFLOWS, name))) continue
    const text = workflow(name)
    const paths = parse(text).on?.pull_request?.paths ?? []
    assert.ok(paths.length > 0, `${name}：路径表读不全`)
    for (const file of [...files, ...localActions(text).map((dir) => `${dir}/action.yml`)])
      assert.ok(matchesPaths(paths, file), `${name} 的路径表没有覆盖 ${file}`)
    assert.ok(!matchesPaths(paths, 'docs/ci.md'), `${name}：纯文档不触发`)
    if (name === 'selfhost-images.yml')
      assert.ok(
        !matchesPaths(paths, 'apps/web/scripts/client-analytics.test.ts'),
        `${name}：构建脚本的测试文件不触发`,
      )
  }
})

test('预发工作流的站点隔离步骤：新旧提交各自找到脚本，参数原样传入', {
  skip: !existsSync(join(WORKFLOWS, 'deploy-staging.yml')) && '仓库不带预发',
}, () => {
  const steps = Object.values(parse(workflow('deploy-staging.yml')).jobs).flatMap(
    (job) => job.steps ?? [],
  )
  const step = (name) => {
    const found = steps.find((item) => item.name === name)
    assert.ok(found?.run, `deploy-staging.yml 缺少步骤「${name}」`)
    return found.run
  }
  const cases = [
    ['Check site isolation', 'check-site-isolation.mjs', ['staging', 'https://s.example']],
  ]
  for (const [name, file, args] of cases) {
    // deploy 是迁移后的新路径，staging 是迁移前旧 main 提交里的路径
    for (const dir of ['deploy', 'staging', null]) {
      const root = mkdtempSync(join(tmpdir(), 'staging-step-'))
      try {
        if (dir) {
          mkdirSync(join(root, 'scripts', dir), { recursive: true })
          writeFileSync(
            join(root, 'scripts', dir, file),
            `console.log(JSON.stringify([${JSON.stringify(dir)}, ...process.argv.slice(2)]))\n`,
          )
        }
        const result = spawnSync('bash', ['-e', '-c', step(name)], {
          cwd: root,
          encoding: 'utf8',
          env: { ...process.env, STAGING_URL: 'https://s.example', DEPLOY_SHA: 'c'.repeat(40) },
        })
        if (!dir) {
          assert.notEqual(result.status, 0, `${name}：新旧脚本都不存在时必须失败`)
          continue
        }
        assert.equal(result.status, 0, `${name}（${dir}）：${result.stderr}`)
        assert.deepEqual(JSON.parse(result.stdout), [dir, ...args], `${name}（${dir}）`)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  }
})
