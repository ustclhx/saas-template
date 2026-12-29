import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkSources } from './check-public-errors.mjs'

const check = (code, path = 'apps/web/src/features/demo/demo.functions.ts') =>
  checkSources({ [path]: code })

test('直接抛出或拒绝字符串、普通对象时报错，页面文件也查', () => {
  for (const code of [
    "export const run = () => { throw 'failed' }",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 源码文本
    'export const run = (id: string) => { throw `failed ${id}` }',
    "export const run = () => { throw { code: 'X' } }",
    "export const run = () => { throw ({ code: 'X' } as const) }",
    "export const run = () => Promise.reject('failed')",
  ]) {
    assert.equal(check(code).length, 1, code)
    assert.equal(check(code, 'apps/web/src/routes/demo.tsx').length, 1, code)
  }
})

test('抛出 Error、跳转，或只在内部判断说明文字时通过', () => {
  for (const code of [
    "export const run = () => { throw new AppError('GONE', 'Gone') }",
    "export const run = () => { throw redirect({ to: '/login' }) }",
    'export async function run() { try { await go() } catch (error) { throw error } }',
    "export const missing = (error: unknown) => error instanceof Error && error.message.startsWith('instance.not_found')",
    "// throw 'failed'\nexport const text = \"throw 'failed'\"",
  ])
    assert.deepEqual(check(code), [], code)
})

test('测试与生成文件不查', () => {
  for (const path of ['apps/web/src/demo.test.ts', 'apps/web/src/demo.gen.ts', 'scripts/demo.ts'])
    assert.deepEqual(check("throw 'failed'", path), [], path)
})

test('start.ts 必须真正注册统一出口', () => {
  const load = "import { serverErrors } from './server/public-error.ts'\n"
  const start = (code) => check(code, 'apps/web/src/start.ts').length
  const options = '({ serializationAdapters: [serverErrors] })'
  assert.equal(start(`${load}createStart(() => ${options})`), 0)
  assert.equal(start(`${load}createStart(() => { return ${options} })`), 0)
  for (const code of [
    `${load}createStart(() => ({}))`,
    `${load}createStart(() => ({ serializationAdapters: [other, serverErrors] }))`,
    // 写在注释、别的对象里，或不是从统一出口引入的，都不算注册
    `${load}// serializationAdapters: [serverErrors]\ncreateStart(() => ({}))`,
    `${load}const unused = ${options}\ncreateStart(() => ({}))`,
    `const serverErrors = {}\ncreateStart(() => ${options})`,
  ])
    assert.equal(start(code), 1, code)
})
