import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { e2eTargetProblems, loadConfig, playwrightConfigs } from './check-e2e-targets.mjs'

const PLAYWRIGHT = `import { defineConfig } from '@playwright/test'\n`
const refused = async (_file, variable) => `Error: Demo must not run; unset ${variable} and retry`
const problems = (files, load = refused) =>
  e2eTargetProblems(Object.keys(files), (file) => files[file], load)

test('按文件名、defineConfig 来源和逐层沿用找出全部配置，不把测试与 vitest 配置算进来', () => {
  const files = {
    'apps/web/playwright.config.ts': PLAYWRIGHT,
    'apps/web/e2e/odd/run.ts': `import { defineConfig, devices } from '@playwright/test'\n`,
    'apps/web/e2e/odd/child.config.ts': `import base from '../../playwright.config.ts'\nexport default base`,
    'apps/web/e2e/odd/deep/leaf.config.ts': `const { default: base } = await import('../child.config.ts')\nexport default base`,
    'apps/web/e2e/fixtures.ts': `import { expect } from '@playwright/test'\n`,
    'apps/web/e2e/home.spec.ts': PLAYWRIGHT,
    'apps/web/vitest.config.ts': `import { defineConfig } from 'vitest/config'\n`,
  }
  assert.deepEqual(
    playwrightConfigs(Object.keys(files), (file) => files[file]),
    [
      'apps/web/e2e/odd/child.config.ts',
      'apps/web/e2e/odd/deep/leaf.config.ts',
      'apps/web/e2e/odd/run.ts',
      'apps/web/playwright.config.ts',
    ],
  )
})

test('没归类、写错类别或写了两行的配置都报出，并给出三种写法', async () => {
  const found = await problems({
    'a/playwright.none.config.ts': PLAYWRIGHT,
    'a/playwright.typo.config.ts': `// e2e-target: locale-only\n${PLAYWRIGHT}`,
    'a/playwright.twice.config.ts': `// e2e-target: remote\n// e2e-target: local-only\n${PLAYWRIGHT}`,
    'a/playwright.ok.config.ts': `// e2e-target: remote\n${PLAYWRIGHT}`,
  })
  assert.equal(found.length, 3)
  assert.match(found[0], /none\.config\.ts：没有写明能连哪里.*local-only.*staging-only.*remote/)
  assert.match(found.join('\n'), /typo\.config\.ts：e2e-target 只能写一行/)
  assert.match(found.join('\n'), /twice\.config\.ts：e2e-target 只能写一行/)
})

test('只限本机的带两个变量各试一次，可连预发的只试正式站，可连远程的不试', async () => {
  const tried = []
  const files = {
    'playwright.local.config.ts': `// e2e-target: local-only\n${PLAYWRIGHT}`,
    'playwright.remote.config.ts': `// e2e-target: remote\n${PLAYWRIGHT}`,
    'playwright.staging.config.ts': `// e2e-target: staging-only\n${PLAYWRIGHT}`,
  }
  const load = (file, variable) => {
    tried.push(`${file} ${variable}`)
    return refused(file, variable)
  }
  assert.deepEqual(await problems(files, load), [])
  assert.deepEqual(tried.sort(), [
    'playwright.local.config.ts PRODUCTION_URL',
    'playwright.local.config.ts STAGING_URL',
    'playwright.staging.config.ts PRODUCTION_URL',
  ])
})

test('真实加载：漏掉一个变量会报出；因别的原因加载失败不算拒绝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'saas-e2e-targets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const refuse = (names) =>
    `for (const name of ${JSON.stringify(names)}) if (process.env[name]) throw new Error(\`Demo must not run; unset \${name} and retry\`)\n`
  const files = {
    'playwright.both.config.ts': refuse(['STAGING_URL', 'PRODUCTION_URL']),
    'playwright.leaky.config.ts': refuse(['STAGING_URL']),
    'playwright.broken.config.ts': `import './missing.ts'\n`,
  }
  for (const [file, body] of Object.entries(files)) {
    files[file] = `// e2e-target: local-only\n${body}export default {}\n`
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), files[file])
  }
  const found = await problems(files, (file, variable) => loadConfig(root, file, variable))
  assert.equal(found.length, 3)
  for (const problem of found.slice(0, 2)) assert.match(problem, /broken\.config\.ts：.*报了别的错/)
  assert.match(found[2], /leaky\.config\.ts：标为 local-only，设了 PRODUCTION_URL 却照常加载/)
})
