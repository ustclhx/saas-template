import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { checkPaymentRuntime } from './check-payment-runtime.mjs'

test('rejects old factory references including imports, aliases and namespace access', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'payment-boundary-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const examples = [
    'createTestPaymentRuntime(env)',
    "import { createTestPaymentRuntime as runtime } from '@saas/billing'; runtime(env)",
    'billing.createTestPaymentRuntime(env)',
    "billing['createTestPaymentRuntime'](env)",
  ]
  for (const [index, source] of examples.entries()) {
    const path = `apps/web/src/entry-${index}.ts`
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), source)
    const errors = await checkPaymentRuntime(root, [path])
    assert.equal(errors.length, 1)
    assert.equal(errors[0].path, path)
  }
})

test('allows the environment factory and ignores comments and test fixtures', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'payment-boundary-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = ['apps/jobs/src/billing.ts', 'packages/billing/src/runtime.test.ts']
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(
      join(root, path),
      path.endsWith('.test.ts')
        ? 'createTestPaymentRuntime(env)'
        : '// createTestPaymentRuntime is obsolete\ncreatePaymentRuntime(env)',
    )
  }
  assert.deepEqual(await checkPaymentRuntime(root, paths), [])
})

test('rejects production imports of e2e fixtures and their virtual modules', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'e2e-boundary-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const examples = [
    ['packages/auth/src/protection.ts', "import '../../../apps/web/e2e/siteverify-worker.ts'"],
    ['apps/web/src/server.ts', "export { siteverifyFixture } from '../e2e/siteverify-fixture.ts'"],
    ['apps/web/src/lazy.ts', "await import('../e2e/siteverify-worker.ts')"],
    ['plugins/studio/src/index.ts', "require('../../../apps/web/e2e/fixtures.ts')"],
    ['apps/web/vite.config.ts', "import { siteverifyFixture } from './e2e/siteverify-fixture.ts'"],
    ['apps/web/scripts/vite-shared.ts', "import 'virtual:e2e-siteverify-fixture'"],
  ]
  for (const [path, source] of examples) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), source)
    const errors = await checkPaymentRuntime(root, [path])
    assert.equal(errors.length, 1, path)
    assert.equal(errors[0].path, path)
    assert.match(errors[0].message, /e2e fixtures/)
  }
})

test('allows e2e-only configs, tests and unrelated e2e mentions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'e2e-boundary-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = {
    'apps/web/e2e/local.vite.ts': "import { siteverifyFixture } from './siteverify-fixture.ts'",
    'apps/web/playwright.config.ts': "import { serverLogPath } from './e2e/server-log.ts'",
    'apps/web/src/auth.test.ts': "import '../e2e/siteverify-worker.ts'",
    'apps/web/src/notes.ts':
      "// e2e/siteverify-worker.ts 只由 e2e 配置注入\nexport const label = 'e2e'",
    'packages/auth/src/e2e-ready.ts': "import { x } from './e2e-helpers.ts'",
  }
  for (const [path, source] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), source)
  }
  assert.deepEqual(await checkPaymentRuntime(root, Object.keys(files)), [])
})
