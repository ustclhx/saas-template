import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// 部署流水线的 Sentry 步骤（scripts/deploy/sentry-release.sh）：没接 Sentry 的项目预发部署不能失败，
// 只配一部分要报错。MemeWhirl 预发曾因 `test … && test …` 在 bash -e 下不退出、空值传给 sentry-cli 而失败。
const script = fileURLToPath(new URL('./sentry-release.sh', import.meta.url))
const FULL = { SENTRY_AUTH_TOKEN: 't', SENTRY_ORG: 'o', SENTRY_PROJECT: 'p' }

function run(mode, env) {
  const dir = mkdtempSync(join(tmpdir(), 'sentry-release-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const log = join(dir, 'calls.log')
  // 假 pnpm：只记录调用，不联网
  writeFileSync(join(bin, 'pnpm'), `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(log)}\n`)
  chmodSync(join(bin, 'pnpm'), 0o755)
  for (const path of ['apps/web/dist/server', 'apps/jobs/dist', 'apps/web/dist/client'])
    mkdirSync(join(dir, path), { recursive: true })
  writeFileSync(join(dir, 'apps/web/dist/server/index.js.map'), '{}')
  writeFileSync(join(dir, 'apps/jobs/dist/index.js.map'), '{}')
  writeFileSync(join(dir, 'apps/web/dist/client/app.js.map'), '{}')
  const result = spawnSync('bash', [script, mode], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, SENTRY_RELEASE: 'abc123', ...env },
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
  return {
    ...result,
    calls,
    clientMapLeft: existsSync(join(dir, 'apps/web/dist/client/app.js.map')),
  }
}

test('没接 Sentry：上传与完成都跳过并告警，退出码 0，客户端 map 照样删除', () => {
  for (const mode of ['upload', 'finalize']) {
    const result = run(mode, {})
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /::warning::Sentry is not configured/)
    assert.deepEqual(result.calls, [])
  }
  assert.equal(run('upload', {}).clientMapLeft, false)
})

test('只配一部分：报错退出，不调用 sentry-cli', () => {
  for (const env of [{ SENTRY_AUTH_TOKEN: 't' }, { SENTRY_ORG: 'o', SENTRY_PROJECT: 'p' }])
    for (const mode of ['upload', 'finalize']) {
      const result = run(mode, env)
      assert.equal(result.status, 1)
      assert.match(result.stdout, /::error::Sentry is partly configured/)
      assert.deepEqual(result.calls, [])
    }
})

test('三项都配：创建发布、注入并上传两份服务端 map，完成时标记发布', () => {
  const upload = run('upload', FULL)
  assert.equal(upload.status, 0, upload.stderr)
  assert.deepEqual(upload.calls, [
    'exec sentry-cli releases new abc123',
    'exec sentry-cli sourcemaps inject apps/web/dist/server',
    'exec sentry-cli sourcemaps inject apps/jobs/dist',
    'exec sentry-cli sourcemaps upload --release abc123 --dist web --validate --strict --wait apps/web/dist/server',
    'exec sentry-cli sourcemaps upload --release abc123 --dist jobs --validate --strict --wait apps/jobs/dist',
  ])
  assert.equal(upload.clientMapLeft, false)
  const finalize = run('finalize', FULL)
  assert.equal(finalize.status, 0, finalize.stderr)
  assert.deepEqual(finalize.calls, ['exec sentry-cli releases finalize abc123'])
})

test('部署流水线只经这个脚本调用 sentry-cli', () => {
  for (const workflow of ['deploy-staging.yml', 'deploy-production.yml']) {
    const path = new URL(`../../.github/workflows/${workflow}`, import.meta.url)
    // selfhost 项目没有 Cloudflare 部署流水线
    if (!existsSync(path)) continue
    const text = readFileSync(path, 'utf8')
    assert.doesNotMatch(
      text,
      /sentry-cli/,
      `${workflow} 直接调用了 sentry-cli：改用 bash scripts/deploy/sentry-release.sh upload|finalize，没接 Sentry 时才能跳过`,
    )
    // 生产从 main 的发布工具目录运行（回滚到旧版本时目标目录可能没有这个脚本），预发直接用本次提交的
    const script =
      workflow === 'deploy-production.yml'
        ? '"\\$RELEASE_TOOLS/\\.\\./deploy/sentry-release\\.sh"'
        : 'scripts/deploy/sentry-release\\.sh'
    for (const mode of ['upload', 'finalize'])
      assert.match(
        text,
        new RegExp(`bash ${script} ${mode}`),
        `${workflow} 的 Sentry ${mode} 步骤必须调用 ${workflow === 'deploy-production.yml' ? '"$RELEASE_TOOLS/../deploy/sentry-release.sh"（回滚兼容）' : 'scripts/deploy/sentry-release.sh'}`,
      )
  }
})

test('回滚到没有这个脚本的旧版本：从发布工具目录调用，工作目录是目标版本，照常跳过并清理客户端 map', () => {
  // run() 的工作目录是一个只有构建产物、没有 scripts/ 的目录，脚本按绝对路径调用，等同生产回滚
  const result = run('upload', {})
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.clientMapLeft, false)
})
