import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { test } from 'node:test'
import { entryFixture } from '../lib/entry-fixture.mjs'
import { checkSecrets, resolveEnvironment, secretRequirements } from './check-secrets.mjs'

test('secret check reports the actual staging payment gaps without printing present secrets', async () => {
  const lines = []
  const missing = {
    web: ['PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID'],
    jobs: secretRequirements.jobs.required,
  }
  const code = await checkSecrets({
    list: async (worker) =>
      [...secretRequirements[worker].required, ...secretRequirements[worker].optional]
        .filter((name) => !missing[worker].includes(name))
        .map((name) => ({ name, type: 'secret_text', value: 'must-not-print' })),
    write: (line) => lines.push(line),
  })
  assert.equal(code, 1)
  assert.deepEqual(lines, [
    'web required: PAYPAL_CLIENT_SECRET',
    'web required: PAYPAL_WEBHOOK_ID',
    'jobs required: STRIPE_SECRET_KEY',
    'jobs required: STRIPE_WEBHOOK_SECRET',
    'jobs required: PAYPAL_CLIENT_ID',
    'jobs required: PAYPAL_CLIENT_SECRET',
    'jobs required: PAYPAL_WEBHOOK_ID',
  ])
})

test('optional secrets do not block an otherwise configured staging environment', async () => {
  const lines = []
  const code = await checkSecrets({
    list: async (worker) => secretRequirements[worker].required.map((name) => ({ name })),
    write: (line) => lines.push(line),
  })
  assert.equal(code, 0)
  assert.deepEqual(lines, [
    'web optional: RESEND_API_KEY',
    'web optional: AI_GATEWAY_TOKEN',
    'web optional: SENTRY_DSN',
    'web optional: R2_ACCESS_KEY_ID',
    'web optional: R2_SECRET_ACCESS_KEY',
    'web optional: INDEXNOW_KEY',
    'web optional: INDEXNOW_KEYS',
    'jobs optional: RESEND_API_KEY',
    'jobs optional: AI_GATEWAY_TOKEN',
    'jobs optional: SENTRY_DSN',
  ])
})

test('secret list failure and invalid output fail closed without exposing CLI output', async () => {
  const errors = []
  const code = await checkSecrets({
    list: async (worker) => {
      if (worker === 'web') throw new Error('private CLI authentication output')
      return { raw: 'private malformed output' }
    },
    write: () => assert.fail('Failed secret listing must not invent missing secrets'),
    error: (line) => errors.push(line),
  })
  assert.equal(code, 1)
  assert.deepEqual(errors, ['web: secret list failed', 'jobs: secret list failed'])
})

test('显式 --env 生效；不指定时带预发默认 staging、不带预发默认 production', async () => {
  assert.equal(
    resolveEnvironment(['--env', 'production'], () => true),
    'production',
  )
  assert.equal(
    resolveEnvironment(['--env=staging'], () => false),
    'staging',
  )
  assert.equal(
    resolveEnvironment([], () => true),
    'staging',
  )
  assert.equal(
    resolveEnvironment([], () => false),
    'production',
  )
  assert.throws(() => resolveEnvironment(['--env', 'Prod;rm']), /--env 无效/)
  // 半残配置：判断本身报错，不悄悄选一个环境
  assert.throws(
    () =>
      resolveEnvironment([], () => {
        throw new Error('预发配置不完整')
      }),
    /预发配置不完整/,
  )
  const asked = []
  await checkSecrets({
    environment: 'production',
    list: async (worker, environment) => {
      asked.push(`${worker}:${environment}`)
      return secretRequirements[worker].required.map((name) => ({ name }))
    },
    write: () => {},
  })
  assert.deepEqual(asked, ['web:production', 'jobs:production'])
})

test('密钥检查命令入口把实际环境传给 Wrangler：显式 --env 优先，默认按有没有预发，半残不查', () => {
  const scripts = [
    'scripts/lib/is-main.mjs',
    'scripts/deploy/resources-lib.mjs',
    'scripts/production/check-wrangler-envs.mjs',
    'scripts/production/staging-presence.mjs',
    'scripts/staging/check-secrets.mjs',
  ]
  const all = JSON.stringify(
    [...new Set(Object.values(secretRequirements).flatMap((item) => item.required))].map(
      (name) => ({ name }),
    ),
  )
  const check = (staging, args) => {
    // 替身 pnpm：记录参数，返回齐全的必填密钥名
    const fixture = entryFixture({ staging, scripts, bins: { pnpm: `printf '%s' '${all}'` } })
    try {
      const result = fixture.run('scripts/staging/check-secrets.mjs', args)
      const envs = fixture.calls().map((line) => {
        const [, worker] = /--filter \S+?\/(\w+)/.exec(line) ?? []
        const [, environment] = /--env (\S+)/.exec(line) ?? []
        return `${worker}:${environment}`
      })
      return { ...result, envs }
    } finally {
      rmSync(fixture.root, { recursive: true, force: true })
    }
  }
  const explicit = check('full', ['--env', 'production'])
  assert.equal(explicit.code, 0, explicit.out)
  assert.deepEqual(explicit.envs, ['web:production', 'jobs:production'])
  assert.deepEqual(check('full', []).envs, ['web:staging', 'jobs:staging'])
  assert.deepEqual(check('none', []).envs, ['web:production', 'jobs:production'])
  const half = check('half', [])
  assert.notEqual(half.code, 0)
  assert.match(half.out, /预发配置不完整/)
  assert.deepEqual(half.envs, [])
})
