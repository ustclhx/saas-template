import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { checkRelease, stagingRunsViaGh } from './check-release.mjs'
import { checkRollback, mainMigrations } from './check-rollback.mjs'
import { checkCi, checkSentry, ciRunsViaGh, workflowRunsViaGh } from './release-policy.mjs'

const sha = 'a'.repeat(40)
const current = 'b'.repeat(40)
const success = {
  head_sha: sha,
  head_branch: 'main',
  event: 'push',
  status: 'completed',
  conclusion: 'success',
}
const quiet = { write: () => {}, summary: () => {} }

test('CI defaults to live and accepts only successful main push runs for the exact SHA', async () => {
  for (const runs of [
    [],
    [{ ...success, head_sha: current }],
    [{ ...success, head_branch: 'feature' }],
    [{ ...success, event: 'pull_request' }],
    [{ ...success, conclusion: 'failure' }],
    [{ ...success, status: 'in_progress', conclusion: null }],
    [{ ...success, status: 'queued', conclusion: 'success' }],
  ]) {
    assert.equal(await checkCi(sha, { ...quiet, ciRuns: async () => runs }), 1)
  }
  assert.equal(await checkCi(sha, { ...quiet, ciRuns: async () => [success] }), 0)
})

test('testing bypass logs its type, reason and actor without querying CI', async () => {
  const logs = []
  const summaries = []
  assert.equal(
    await checkCi(sha, {
      phase: 'testing',
      actor: 'maintainer',
      write: (line) => logs.push(line),
      summary: (value) => summaries.push(value),
      ciRuns: () => assert.fail('must bypass CI query'),
    }),
    0,
  )
  assert.match(logs[0], /::warning.*testing.*RELEASE_PHASE=testing.*maintainer/)
  assert.match(summaries[0], /testing.*RELEASE_PHASE=testing.*maintainer/s)
})

test('testing bypass preserves an explicitly supplied reason', async () => {
  const summaries = []
  assert.equal(
    await checkCi(sha, {
      ...quiet,
      phase: 'testing',
      reason: 'pre-launch validation',
      summary: (value) => summaries.push(value),
    }),
    0,
  )
  assert.match(summaries[0], /pre-launch validation/)
})

test('hotfix bypass requires dispatch and a nonempty reason, and records escaped audit data', async () => {
  for (const options of [
    { event: 'push', reason: 'urgent' },
    { event: 'workflow_dispatch', reason: '  ' },
  ]) {
    assert.equal(await checkCi(sha, { ...quiet, bypass: 'hotfix', ...options }), 1)
  }
  const logs = []
  const summaries = []
  assert.equal(
    await checkCi(sha, {
      event: 'workflow_dispatch',
      bypass: 'hotfix',
      reason: 'outage\n::error::<script>',
      actor: 'operator',
      write: (line) => logs.push(line),
      summary: (value) => summaries.push(value),
    }),
    0,
  )
  assert.match(logs[0], /hotfix.*outage%0A.*operator/)
  assert.ok(!summaries[0].includes('<script>'))
})

test('unknown release phase fails closed', async () => {
  assert.equal(await checkCi(sha, { ...quiet, phase: 'test', ciRuns: async () => [success] }), 1)
})

test('Sentry configuration is required in live, including when the phase is unset', () => {
  assert.equal(checkSentry({}, quiet), 1)
  assert.equal(checkSentry({ RELEASE_PHASE: 'testing' }, quiet), 0)
  const config = {
    SENTRY_DSN: 'dsn',
    SENTRY_AUTH_TOKEN: 'token',
    SENTRY_ORG: 'org',
    SENTRY_PROJECT: 'project',
  }
  assert.equal(checkSentry(config, quiet), 0)
  assert.equal(checkSentry({ ...config, SENTRY_DSN: '' }, quiet), 1)
})

/** 迁移逐步增加的 main 历史：0000 → 0001 有声明 → 0002 没有声明 → 0003 有声明 */
const MIGRATION_SQL = [
  ['0000_base', 'SELECT 1;'],
  ['0001_safe', '-- rollback-safe: expand only\nSELECT 1;'],
  ['0002_unsafe', "SELECT '-- rollback-safe: not a comment';\n-- rollback-safe:   \nDROP TABLE x;"],
  ['0003_safe', '-- rollback-safe: adds a nullable column\nSELECT 3;'],
]
const row = (index, sql = MIGRATION_SQL[index][1]) => ({
  when: 1000 + index,
  hash: createHash('sha256').update(sql).digest('hex'),
})

function migrationRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'release-rollback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init')
  git('config', 'user.name', 'Release test')
  git('config', 'user.email', 'release@example.test')
  const migrations = join(dir, 'packages/db/migrations')
  mkdirSync(join(migrations, 'meta'), { recursive: true })
  const commit = (message) => {
    git('add', '.')
    git('commit', '-m', message)
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  }
  MIGRATION_SQL.forEach(([tag, sql], index) => {
    writeFileSync(join(migrations, `${tag}.sql`), sql)
    const entries = MIGRATION_SQL.slice(0, index + 1).map(([name], idx) => ({
      idx,
      when: 1000 + idx,
      tag: name,
    }))
    writeFileSync(join(migrations, 'meta/_journal.json'), JSON.stringify({ entries }))
    commit(tag)
  })
  return { dir, git, commit, migrations }
}

test('发布门禁：按数据库已应用的迁移判断，比目标新的每一条都要在 main 历史里有声明', async (t) => {
  const { dir, commit, migrations } = migrationRepo(t)
  // 应用之后才补的声明不算数：以数据库里那一份内容为准
  writeFileSync(join(migrations, '0002_unsafe.sql'), `-- rollback-safe: added later\nDROP TABLE x;`)
  commit('后补声明')
  const own = (count) =>
    MIGRATION_SQL.slice(0, count).map(([tag, sql], index) => ({ when: 1000 + index, tag, sql }))
  const check = async (applied, target) => {
    const lines = []
    const code = await checkRollback({
      applied: async () => applied,
      target: async () => (Array.isArray(target) ? target : own(target)),
      migrations: (whens) => mainMigrations(dir, whens),
      write: (line) => lines.push(line),
    })
    return { code, output: lines.join('\n') }
  }
  for (const [name, applied, targetCount] of [
    ['首次上线，没有迁移记录', [], 4],
    ['正常向前', [row(0), row(1)], 4],
    ['同一版本重发', [row(0), row(1), row(2), row(3)], 4],
    ['迁移后 jobs 失败，退回上一版：多出的迁移有声明', [row(0), row(1)], 1],
    [
      '目标已有的迁移只改过整行注释与空行',
      [row(0), row(1)],
      [own(1)[0], { ...own(2)[1], sql: '-- 说明\n\nSELECT 1;' }],
    ],
  ]) {
    const { code, output } = await check(applied, targetCount)
    assert.equal(code, 0, `${name}：${output}`)
  }
  for (const [name, applied, targetCount, reason] of [
    [
      '迁移后 jobs 失败，退回上一版：多出的迁移没有声明',
      [0, 1, 2].map((i) => row(i)),
      2,
      /0002_unsafe 应用时没有声明/,
    ],
    [
      '向旧提交打新标签，多条里有一条没声明',
      [0, 1, 2, 3].map((i) => row(i)),
      1,
      /0002_unsafe 应用时没有声明/,
    ],
    ['哈希不一致', [row(0), row(1, 'SELECT 2;')], 1, /0001_safe .*哈希不一致/],
    ['手工应用过 main 上没有的迁移', [row(0), { when: 1500, hash: 'x' }], 4, /when 1500.*找不到/],
    [
      '同一 when 而内容不同',
      [row(0), row(1)],
      [own(1)[0], { ...own(2)[1], tag: '0001_other', sql: 'SELECT 9;' }],
      /0001_other 与数据库里已应用的那一份内容不同（数据库里的是 0001_safe）.*核对数据库的实际结构/,
    ],
    [
      '数据库里的原文在 main 历史里找不到：只差注释也无从确认',
      [row(0), row(1, '-- 别处的注释\nSELECT 1;')],
      2,
      /0001_safe 与数据库里已应用的那一份内容不同，数据库里的那一份在 main 历史里也找不到/,
    ],
    [
      '目标的迁移时间早于最新记录，永远不会执行',
      [row(0), row(3)],
      4,
      /0001_safe 还没有应用.*when（1001）早于数据库最新的记录（1003）.*改到 1003 之后/,
    ],
    ['记录不完整', [row(0), { when: 0, hash: 'x' }], 4, /读取数据库的迁移记录失败/],
  ]) {
    const { code, output } = await check(applied, targetCount)
    assert.equal(code, 1, name)
    assert.match(output, reason, name)
  }
  // 多条有问题时只列有问题的，有声明的照常写明
  const mixed = await check(
    [0, 1, 2, 3].map((index) => row(index)),
    1,
  )
  assert.equal(mixed.output.match(/::error::/g).length, 1)
  assert.match(mixed.output, /0003_safe 已声明兼容旧代码/)
})

test('发布门禁：读不到数据库、目标日志或 main 历史时停下，不输出原始错误', async () => {
  const secret = () => {
    throw new Error('connect ECONNREFUSED postgres://user:secret@db.internal/app')
  }
  const working = {
    applied: async () => [row(0), row(1)],
    target: async () => [{ when: 1000, tag: '0000_base', sql: MIGRATION_SQL[0][1] }],
    migrations: async () => new Map([[1001, [{ tag: '0001_safe', sql: MIGRATION_SQL[1][1] }]]]),
  }
  for (const [broken, reason] of [
    ['applied', /读取数据库的迁移记录失败/],
    ['target', /读取目标提交与 main 历史里的迁移失败/],
    ['migrations', /读取目标提交与 main 历史里的迁移失败/],
  ]) {
    const lines = []
    const write = (line) => lines.push(line)
    assert.equal(await checkRollback({ ...working, write }), 0)
    assert.equal(await checkRollback({ ...working, [broken]: secret, write }), 1)
    assert.match(lines.join('\n'), reason)
    assert.doesNotMatch(lines.join('\n'), /secret|db\.internal|ECONN/)
  }
})

// ---------- 推送标签：GitHub 运行标签所指提交里的发布流程 ----------

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const WORKFLOW = '.github/workflows/deploy-production.yml'
/** 2026-12-19 的 main，迁移核对还只在手动触发时运行 */
const OLD_COMMIT = 'ef226924'
/** 上面那一版的 verify 与迁移核对；浅克隆或衍生项目里取不到历史时用它 */
const OLD_SAMPLE = `name: Deploy production
jobs:
  verify:
    steps:
      - id: release
        run: |
          release_ref="$GITHUB_REF"
          if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ] && [ -n "$TAG_INPUT" ]; then
            release_ref="refs/tags/$TAG_INPUT"
          fi
          if [[ "$release_ref" != refs/tags/v* ]]; then
            echo '::error::A v* version tag is required; dispatch on main with the tag input'
            exit 1
          fi
          sha=$(git rev-parse --verify "$release_ref^{commit}")
          node scripts/production/check-release.mjs "$sha"
          echo "sha=$sha" >> "$GITHUB_OUTPUT"
          echo "tools_sha=$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"
`
const releaseStep = (yaml) =>
  parse(yaml).jobs.verify.steps.find((step) => step.id === 'release').run

function oldWorkflow() {
  const shown = spawnSync('git', ['show', `${OLD_COMMIT}:${WORKFLOW}`], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  if (shown.status !== 0) return OLD_SAMPLE
  assert.equal(releaseStep(OLD_SAMPLE), releaseStep(shown.stdout), '固定样本要与真实历史一致')
  return shown.stdout
}

test('旧提交打新标签：旧流程也会走到 main 的检查并停下，绕过不管用；从 main 手动发布同一提交可以通过', {
  skip: !existsSync(join(ROOT, WORKFLOW)) && '自托管项目没有这个工作流',
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-old-workflow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  const git = (...args) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const write = (path, content) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  const commit = (tag) => {
    git('add', '.')
    git('commit', '-m', tag)
    git('tag', tag)
  }
  mkdirSync(repo)
  git('init')
  git('config', 'user.name', 'Release test')
  git('config', 'user.email', 'release@example.test')
  write('README.md', '还没有发布流程')
  commit('v0.0.1')
  const old = oldWorkflow()
  write(WORKFLOW, old)
  commit('v0.1.0')
  const current = readFileSync(join(ROOT, WORKFLOW), 'utf8')
  write(WORKFLOW, current)
  for (const app of ['web', 'jobs']) write(`apps/${app}/wrangler.jsonc`, '{ "env": {} }')
  for (const path of ['scripts/lib', 'scripts/production', 'scripts/deploy'])
    cpSync(join(ROOT, path), join(repo, path), { recursive: true })
  commit('v0.2.0')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  // 替身 gh：查询哪个提交，就答它的 CI 成功
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const [sha] = process.argv.join(' ').match(/[0-9a-f]{40}/)
console.log(JSON.stringify({ head_sha: sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success' }))
`,
  )
  chmodSync(join(bin, 'gh'), 0o755)
  const verify = (yaml, env) => {
    const output = join(dir, 'output')
    writeFileSync(output, '')
    const result = spawnSync('bash', ['-e', '-c', releaseStep(yaml)], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        HOME: dir,
        PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
        GITHUB_REPOSITORY: 'acme/app',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        ...env,
      },
    })
    return {
      code: result.status,
      text: `${result.stdout}${result.stderr}`,
      output: readFileSync(output, 'utf8'),
    }
  }
  const push = (tag, extra) => ({
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: `refs/tags/${tag}`,
    ...extra,
  })
  for (const env of [
    push('v0.1.0'),
    push('v0.1.0', { RELEASE_PHASE: 'testing' }),
    push('v0.1.0', { RELEASE_BYPASS: 'hotfix', RELEASE_REASON: '紧急' }),
    push('v0.0.1'),
  ]) {
    const stopped = verify(old, env)
    assert.equal(stopped.code, 1, stopped.text)
    assert.match(stopped.text, /旧的发布流程.*选 main 分支，手动运行 Deploy production/)
    assert.equal(stopped.output, '', '停下时不能把提交交给部署作业')
  }
  const manual = verify(current, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    TAG_INPUT: 'v0.1.0',
  })
  assert.equal(manual.code, 0, manual.text)
  assert.match(manual.output, new RegExp(`^sha=${git('rev-parse', 'v0.1.0').trim()}$`, 'm'))
  const latest = verify(current, push('v0.2.0'))
  assert.equal(latest.code, 0, latest.text)
})

test('模板发版的 template-v* 标签不部署，不比对发布流程', async () => {
  const check = (ref) =>
    checkRelease(sha, {
      ...quiet,
      event: 'push',
      ref,
      isOnMain: async () => true,
      hasStaging: false,
      sameWorkflow: async () => false,
      ciRuns: async () => [success],
    })
  assert.equal(await check('refs/tags/template-v1.0.0'), 0)
  assert.equal(await check('refs/tags/v1.0.0'), 1)
})

// ---------- 读取运行记录：按 head_sha、逐页读完、不用 status=success 筛选 ----------

/** gh 命令替身：记录实际参数，按页输出（--paginate 配 --jq 时每条一行、跨页连续） */
function ghStub(pages, deploy = 'success') {
  const calls = []
  const exec = async (command, args) => {
    // 预发查询还会逐个读成功运行里 deploy 的结论
    if (args.some((arg) => /\/jobs\?/.test(arg))) return { stdout: `${deploy}\n` }
    calls.push([command, ...args])
    return {
      stdout: pages.map((page) => page.map((run) => `${JSON.stringify(run)}\n`).join('')).join(''),
    }
  }
  return { calls, exec }
}

test('读运行记录：按 head_sha 查询、--paginate 逐页读完，请求里没有 status=success 筛选', async () => {
  process.env.GITHUB_REPOSITORY = 'owner/repo'
  const page1 = Array.from({ length: 100 }, () => ({ ...success, conclusion: 'failure' }))
  const page2 = [success]
  const ci = ghStub([page1, page2])
  const runs = await ciRunsViaGh(sha, ci.exec)
  assert.equal(runs.length, 101)
  const [command, ...args] = ci.calls[0] ?? []
  assert.equal(command, 'gh')
  assert.ok(args.includes('--paginate'))
  const url = args.find((arg) => arg.startsWith('repos/'))
  assert.match(url ?? '', /^repos\/owner\/repo\/actions\/workflows\/ci\.yml\/runs\?/)
  const query = new URLSearchParams((url ?? '').split('?')[1])
  assert.equal(query.get('head_sha'), sha)
  assert.equal(query.get('branch'), 'main')
  assert.equal(query.get('event'), 'push')
  assert.equal(query.get('status'), null)
  // 第 101 条（第 2 页）的成功记录要算上
  assert.equal(await checkCi(sha, { ...quiet, ciRuns: () => ciRunsViaGh(sha, ci.exec) }), 0)

  const staging = ghStub([[{ head_sha: sha, status: 'completed', conclusion: 'success' }]])
  const committedAt = async () => '2026-12-01T08:00:00+08:00'
  await stagingRunsViaGh(sha, { exec: staging.exec, committedAt })
  const stagingUrl = staging.calls[0]?.find((arg) => arg.startsWith('repos/'))
  assert.match(stagingUrl ?? '', /workflows\/deploy-staging\.yml\/runs\?/)
  assert.equal(new URLSearchParams((stagingUrl ?? '').split('?')[1]).get('status'), null)
  assert.ok(staging.calls[0]?.includes('--paginate'))
  assert.match(staging.calls[0]?.at(-1) ?? '', /display_title/)
  // 自动发布与手动重发的记录可能挂在别的提交上：另按时间查，GitHub 对这类查询最多返回 1000 条，翻页有上界
  const queries = staging.calls.map(
    (call) => new URLSearchParams(call.find((arg) => arg.startsWith('repos/')).split('?')[1]),
  )
  assert.deepEqual(
    queries.map((query) => ['head_sha', 'created', 'event', 'branch'].map((key) => query.get(key))),
    [
      [sha, null, null, null],
      [null, '2026-12-01T00:00:00Z..2026-12-08T00:00:00Z', 'workflow_run', 'main'],
      [null, '>=2026-12-01T00:00:00Z', 'workflow_dispatch', 'main'],
    ],
  )
  await assert.rejects(
    stagingRunsViaGh(sha, { exec: staging.exec, committedAt: async () => '' }),
    /commit time/,
  )
})

test('同一提交多次运行：有一次已完成且成功即通过；只有进行中或失败、或成功的是别的提交都不通过', async () => {
  process.env.GITHUB_REPOSITORY = 'owner/repo'
  const decide = (pages) => {
    const stub = ghStub(pages)
    return checkCi(sha, { ...quiet, ciRuns: () => ciRunsViaGh(sha, stub.exec) })
  }
  assert.equal(
    await decide([
      [
        { ...success, conclusion: 'failure' },
        { ...success, conclusion: 'cancelled' },
      ],
      [success],
    ]),
    0,
  )
  assert.equal(await decide([[{ ...success, status: 'in_progress', conclusion: null }]]), 1)
  assert.equal(
    await decide([[{ ...success, conclusion: 'failure' }], [{ ...success, head_sha: current }]]),
    1,
  )
  assert.equal(await decide([]), 1)
})

test('预发查询：按 head_sha 查询；第 2 页（第 101 条起）的成功记录要算上；只看 conclusion 不够，要求已完成', async () => {
  process.env.GITHUB_REPOSITORY = 'owner/repo'
  const done = { head_sha: sha, status: 'completed', conclusion: 'success' }
  const release = (pages, deploy) => {
    const stub = ghStub(pages, deploy)
    return {
      stub,
      result: checkRelease(sha, {
        ...quiet,
        isOnMain: async () => true,
        stagingRuns: () =>
          stagingRunsViaGh(sha, {
            exec: stub.exec,
            committedAt: async () => '2026-12-01T00:00:00Z',
          }),
        ciRuns: async () => [success],
      }),
    }
  }
  // 查询带 head_sha
  const first = release([[done]])
  assert.equal(await first.result, 0)
  const url = first.stub.calls[0]?.find((arg) => arg.startsWith('repos/'))
  assert.equal(new URLSearchParams((url ?? '').split('?')[1]).get('head_sha'), sha)
  // 第 1 页 100 条失败，第 2 页才有成功：读到第 101 条并通过
  const failed = { ...done, conclusion: 'failure' }
  assert.equal(await release([Array.from({ length: 100 }, () => failed), [done]]).result, 0)
  // 进行中、排队中（即使 conclusion 写着 success）都不算
  assert.equal(await release([[{ ...done, status: 'in_progress', conclusion: null }]]).result, 1)
  assert.equal(await release([[{ ...done, status: 'queued' }]]).result, 1)
  // 线上已经更新而跳过发布的运行也是 success，不能当作发布过
  assert.equal(await release([[done]], 'skipped').result, 1)
})

test('发布策略的子命令写死在工作流里：目标值写成 sentry、标签名或短号都进不了别的检查', () => {
  const script = fileURLToPath(new URL('./release-policy.mjs', import.meta.url))
  const env = {
    PATH: process.env.PATH,
    RELEASE_PHASE: 'testing',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
  }
  for (const args of [
    ['ci', 'sentry'],
    ['ci', 'v1.0.0'],
    ['ci', 'abc1234'],
    ['ci', ''],
    ['ci'],
    [sha],
    [],
  ]) {
    const { status, stderr } = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env,
    })
    assert.equal(status, 1, JSON.stringify(args))
    assert.match(stderr, /release check: /)
  }
})
