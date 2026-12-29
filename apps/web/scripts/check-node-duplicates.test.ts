import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findDuplicateSources } from './check-node-duplicates.mjs'

const SHARED = 'packages/shared/src/errors.ts'
const CODE = '//#region ../packages/shared/src/errors.ts\nvar AppError = class {};\n//#endregion\n'
const VIRTUAL = '//#region \\0rolldown/runtime.js\nvar __create = Object.create;\n//#endregion\n'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'node-duplicates-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function chunk(file: string, code: string, map?: object) {
  const path = join(dir, 'server', file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, code)
  if (map) writeFileSync(`${path}.map`, JSON.stringify({ mappings: 'AAAA', ...map }))
}
const find = () => findDuplicateSources(join(dir, 'server'), dir)

describe('findDuplicateSources', () => {
  it('找出进入多个产物文件的仓库源文件，放行启动文件、第三方依赖与虚拟模块', () => {
    chunk('index.mjs', CODE, { sources: [`../${SHARED}`] })
    chunk('application.mjs', CODE, {
      sources: [
        `../${SHARED}`,
        '../src/node/http.ts',
        '../node_modules/zod/index.js',
        'virtual:entry',
        null,
      ],
    })
    chunk('_ssr/ssr.mjs', CODE, {
      sources: [`../../${SHARED}`, '../../node_modules/zod/index.js', 'virtual:entry'],
    })
    expect(find()).toEqual({
      checked: 2,
      unverifiable: [],
      duplicates: [{ file: SHARED, outputs: ['_ssr/ssr.mjs', 'application.mjs'] }],
    })
  })

  it('只缺其中一份映射、或映射是空的时，指出是哪个文件', () => {
    chunk('application.mjs', CODE, { sources: [`../${SHARED}`] })
    chunk('_ssr/lazy.mjs', CODE)
    chunk('_ssr/empty.mjs', CODE, { sources: [] })
    chunk('_ssr/unmapped.mjs', CODE, { sources: ['../../src/other.ts'], mappings: '' })
    // 只有生成列号、没有源文件的片段
    chunk('_ssr/unplaced.mjs', CODE, { sources: ['../../src/other.ts'], mappings: 'A' })
    expect(find()).toEqual({
      checked: 1,
      unverifiable: [
        { output: '_ssr/empty.mjs', reason: expect.any(String) },
        { output: '_ssr/lazy.mjs', reason: expect.any(String) },
        { output: '_ssr/unmapped.mjs', reason: expect.any(String) },
        { output: '_ssr/unplaced.mjs', reason: expect.any(String) },
      ],
      duplicates: [],
    })
  })

  it('映射停在第一遍的中间文件时算无法核对，中间文件只有虚拟模块时放行', () => {
    const intermediate = '../../node_modules/.nitro/vite/services/ssr/assets/a.js'
    chunk('_ssr/a.mjs', CODE, { sources: [intermediate], sourcesContent: [CODE] })
    chunk('_ssr/no-content.mjs', CODE, { sources: [intermediate] })
    chunk('_ssr/runtime.mjs', CODE, {
      sources: [intermediate],
      sourcesContent: [`${VIRTUAL}export { __create };\n`],
    })
    expect(find().unverifiable.map(({ output }) => output)).toEqual([
      '_ssr/a.mjs',
      '_ssr/no-content.mjs',
    ])
  })

  it('没有映射的纯转发与打包器运行时放行，混入其他代码就不放行', () => {
    const forward =
      'import "./b.mjs";\nimport { a,\n  b } from "./b.mjs";\nexport { a, b as default };\nexport * as c from "./c.mjs";\n'
    chunk('forward.mjs', forward)
    chunk('_runtime.mjs', `import { createRequire } from "node:module";\n${VIRTUAL}export {};\n`)
    chunk('mixed.mjs', `${VIRTUAL}${forward}register();\n`)
    chunk('declared.mjs', 'export var AppError = class {};\n')
    const icons =
      'import { require_icons } from "./b.mjs";\nvar import_icons = require_icons();\nexport { import_icons };\n'
    chunk('icons.mjs', icons, { sources: ['../src/icons.ts'], mappings: '' })
    chunk('icons-esm.mjs', 'var import_icons = /* @__PURE__ */ __toESM(require_icons(), 1);\n', {
      sources: ['../src/icons-esm.ts'],
      mappings: '',
    })
    // 没有列出源文件时，看不出取值语句是谁写的
    chunk('icons-unknown.mjs', icons)
    expect(find().unverifiable.map(({ output }) => output)).toEqual([
      'declared.mjs',
      'icons-unknown.mjs',
      'mixed.mjs',
    ])
  })

  it('仓库源码写得与转接语句一样、又丢了映射时，仍能比对出重复', () => {
    const registry =
      'import { require_registry } from "./b.mjs";\nvar import_registry = require_registry();\nexport { import_registry };\n'
    chunk('application.mjs', registry, { sources: ['../src/registry.ts'] })
    chunk('_ssr/lazy.mjs', registry, { sources: ['../../src/registry.ts'], mappings: '' })
    expect(find().duplicates).toEqual([
      { file: 'src/registry.ts', outputs: ['_ssr/lazy.mjs', 'application.mjs'] },
    ])
  })
})
