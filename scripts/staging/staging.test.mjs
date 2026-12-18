import assert from 'node:assert/strict'
import { test } from 'node:test'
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
