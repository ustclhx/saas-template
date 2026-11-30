import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { checkMediaImports, createChecker, parseModule } from './check-media-imports.mjs'

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'media-imports-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const ai = {
  'packages/ai/src/index.ts': "export * from './media/index.ts'\nexport * from './models.ts'\n",
  'packages/ai/src/client.ts': 'export const clientOnly = 1\n',
  'packages/ai/src/models.ts':
    "import type { Definition } from './media/registry.ts'\nexport const modelValues = 1\n",
  'packages/ai/src/media/index.ts':
    "export * from './catalog.ts'\nexport * from './enabled.ts'\nexport * from './registry.ts'\n",
  'packages/ai/src/media/catalog.ts': 'export const mediaProviderCatalog = []\n',
  'packages/ai/src/media/enabled.ts':
    "import { getEntry } from './catalog.ts'\nexport function assertKnown() {}\n",
  'packages/ai/src/media/registry.ts':
    "import { createFal } from './fal.ts'\nexport interface Definition {}\nexport const mediaProviderDefinitions = []\n",
  'packages/ai/src/media/fal.ts': "export const host = 'fal.media'\n",
}

test('parseModule 跳过类型导入与 type 说明符，保留值导入和再导出', () => {
  const info = parseModule(`import type { A } from './a.ts'
import { type B, c, d as e } from './b.ts'
// import { commented } from './c.ts'
import * as ns from './d.ts'
export * from './e.ts'
export { f as g, type H } from './f.ts'
export async function run() {}
export const value = 1`)
  assert.deepEqual(info.imports, [
    { specifier: './b.ts', names: ['c', 'd'] },
    { specifier: './d.ts', names: ['*'] },
  ])
  assert.deepEqual(info.reexportAll, ['./e.ts'])
  assert.deepEqual(info.reexportNamed, [{ name: 'g', from: 'f', specifier: './f.ts' }])
  assert.deepEqual([...info.localExports], ['run', 'value'])
})

test('核心文件引用注册表导出时报出链路，目录、类型与无关导出通过', () => {
  const root = fixture({
    ...ai,
    'apps/web/src/bad.ts': "import { mediaProviderDefinitions } from '@saas/ai'\n",
    'apps/web/src/good.ts': `import { assertKnown, mediaProviderCatalog, modelValues, type Definition } from '@saas/ai'
import type { Other } from '@saas/ai'
import { clientOnly } from '@saas/ai/client'
`,
    'apps/web/src/bad.test.ts': "import { mediaProviderDefinitions } from '@saas/ai'\n",
    'apps/web/src/plugins.gen.ts': "import { mediaProviderDefinitions } from '@saas/ai'\n",
    'apps/jobs/src/namespace.ts': "import * as ai from '@saas/ai'\n",
  })
  try {
    assert.deepEqual(checkMediaImports(root).sort(), [
      'apps/jobs/src/namespace.ts: @saas/ai 的 * 引入了插件专用模块（index.ts → media/index.ts → media/registry.ts）',
      'apps/web/src/bad.ts: @saas/ai 的 mediaProviderDefinitions 引入了插件专用模块（media/registry.ts）',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('经轻量模块间接到达注册表也会报出', () => {
  const root = fixture({
    ...ai,
    'packages/ai/src/media/enabled.ts':
      "import { mediaProviderDefinitions } from './registry.ts'\nexport function assertKnown() {}\n",
    'apps/web/src/settings.ts': "import { assertKnown } from '@saas/ai'\n",
  })
  try {
    assert.deepEqual(checkMediaImports(root), [
      'apps/web/src/settings.ts: @saas/ai 的 assertKnown 引入了插件专用模块（media/enabled.ts → media/registry.ts）',
    ])
    assert.equal(
      createChecker({ root }).definingModule(join(root, 'packages/ai/src/index.ts'), 'missing'),
      null,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('当前仓库的核心代码不引用媒体注册表与适配器', () => {
  assert.deepEqual(checkMediaImports(), [])
})
