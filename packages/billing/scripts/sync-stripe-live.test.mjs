import assert from 'node:assert/strict'
import { test } from 'node:test'
import { catalogTuples, describeLiveSync, liveSyncConfig } from './sync-stripe-live.ts'

const base = {
  STRIPE_SECRET_KEY: 'rk_live_offline',
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: 'postgres://app@db.example/myapp',
  BILLING_SYNC_DATABASE_CONFIRM: 'myapp',
}

test('默认演练；写入才要求 live 密钥；目标库名必须确认', () => {
  assert.equal(liveSyncConfig(base).apply, false)
  assert.equal(liveSyncConfig({ ...base, BILLING_SYNC_CONFIRM: 'stripe-live' }).apply, true)
  // 演练不调用 Stripe，不需要也不校验密钥
  assert.deepEqual(liveSyncConfig({ ...base, STRIPE_SECRET_KEY: undefined }), {
    apply: false,
    connectionString: base.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
  })
  for (const key of [undefined, 'sk_test_offline', 'pk_live_offline'])
    assert.throws(
      () =>
        liveSyncConfig({ ...base, STRIPE_SECRET_KEY: key, BILLING_SYNC_CONFIRM: 'stripe-live' }),
      /Stripe live credentials are required/,
    )
  assert.throws(
    () => liveSyncConfig({ ...base, BILLING_SYNC_DATABASE_CONFIRM: 'other' }),
    /must match the target database name/,
  )
  assert.throws(
    () =>
      liveSyncConfig({
        ...base,
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: undefined,
      }),
    /Explicit billing database URL is required/,
  )
  assert.throws(
    () =>
      liveSyncConfig({
        ...base,
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: 'mysql://db.example/myapp',
      }),
    /Expected a PostgreSQL billing database URL/,
  )
})

test('演练清单：已映射的列出 Price ID，目录内未映射的计入新增，目录外旧占位单独标注', () => {
  const catalog = new Set(['pro|USD|1900|month', 'credits|USD|1000|'])
  const lines = describeLiveSync(
    [
      {
        key: 'pro',
        currency: 'USD',
        amount: 1900,
        mapping: 'unsynced:stripe:a',
        interval: 'month',
      },
      {
        key: 'pro',
        currency: 'USD',
        amount: 999,
        mapping: 'unsynced:stripe:old',
        interval: 'month',
      },
      { key: 'credits', currency: 'USD', amount: 1000, mapping: 'price_live_1', interval: null },
    ],
    catalog,
  )
  assert.deepEqual(lines, [
    'pro USD 1900 /month unsynced',
    'pro USD 999 /month unsynced (not in catalog, ignored)',
    'credits USD 1000 price_live_1',
    'Would create 1 live Stripe prices:',
    '  + pro USD 1900 /month',
  ])
})

test('目录元组与模板价目一致（衍生项目改价目后演练随之变化）', () => {
  const tuples = catalogTuples()
  assert.ok(tuples.size > 0)
  for (const tuple of tuples) assert.match(tuple, /^[a-z0-9_-]+\|USD\|\d+\|(month|year)?$/)
})
