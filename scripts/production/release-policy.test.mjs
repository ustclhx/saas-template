import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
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
  const check = async (applied, targetCount) => {
    const lines = []
    const code = await checkRollback({
      applied: async () => applied,
      targetWhens: async () => Array.from({ length: targetCount }, (_, index) => 1000 + index),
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
    ['目标已有的迁移只改过注释：哈希不同也不拦', [{ ...row(0), hash: 'other' }, row(1)], 4],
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
    ['记录不完整', [row(0), { when: 0, hash: 'x' }], 4, /读取生产数据库的迁移记录失败/],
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
    targetWhens: async () => [1000],
    migrations: async () => new Map([[1001, [{ tag: '0001_safe', sql: MIGRATION_SQL[1][1] }]]]),
  }
  for (const [broken, reason] of [
    ['applied', /读取生产数据库的迁移记录失败/],
    ['targetWhens', /读取目标提交与 main 历史里的迁移失败/],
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

// ---------- 读取运行记录：按 head_sha、逐页读完、不用 status=success 筛选 ----------

/** gh 命令替身：记录实际参数，按页输出（--paginate 配 --jq 时每条一行、跨页连续） */
function ghStub(pages) {
  const calls = []
  const exec = async (command, args) => {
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
  await stagingRunsViaGh(sha, staging.exec)
  const stagingUrl = staging.calls[0]?.find((arg) => arg.startsWith('repos/'))
  assert.match(stagingUrl ?? '', /workflows\/deploy-staging\.yml\/runs\?/)
  assert.equal(new URLSearchParams((stagingUrl ?? '').split('?')[1]).get('status'), null)
  assert.ok(staging.calls[0]?.includes('--paginate'))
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
  const release = (pages) => {
    const stub = ghStub(pages)
    return {
      stub,
      result: checkRelease(sha, {
        ...quiet,
        isOnMain: async () => true,
        stagingRuns: () => stagingRunsViaGh(sha, stub.exec),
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
})
