import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkSources, checkStart } from './check-public-errors.mjs'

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

const LOAD = `import { createStart } from '@tanstack/react-start'
import { serverErrors } from './server/public-error.ts'
`
const VALID = `${LOAD}export const startInstance = createStart(() => ({
  serializationAdapters: [serverErrors, other],
  functionMiddleware: [],
}))`

test('start.ts 按约定写法注册统一出口时通过', () => {
  assert.deepEqual(checkStart(VALID), [])
})

test('start.ts 缺失或写法不符时失败，并写明允许的写法', () => {
  const start = (options) => `${LOAD}export const startInstance = createStart(() => (${options}))`
  const cases = {
    文件缺失: undefined,
    没有注册: start('{}'),
    只写在注释里: start('{ /* serializationAdapters: [serverErrors] */ }'),
    不是第一项: start('{ serializationAdapters: [other, serverErrors] }'),
    '实际导出的是空配置，另有一个没用到的调用': `${start('{}')}
createStart(() => ({ serializationAdapters: [serverErrors] }))`,
    后面的展开可能覆盖: start('{ serializationAdapters: [serverErrors], ...rest }'),
    重复的属性: start('{ serializationAdapters: [serverErrors], serializationAdapters: [] }'),
    计算出来的属性名: start('{ serializationAdapters: [serverErrors], [key]: [] }'),
    没有导出: VALID.replace('export const', 'const'),
    先算再返回: VALID.replace('=> ({', '=> { return {').replace('}))', '} })'),
    导入用了别名: VALID.replace('{ createStart }', '{ createStart as start }').replace(
      'createStart(()',
      'start(()',
    ),
    别处的同名函数: VALID.replace('@tanstack/react-start', './fixture.ts'),
    别处的同名适配器: VALID.replace('./server/public-error.ts', './fixture.ts'),
  }
  for (const [name, text] of Object.entries(cases)) {
    const problems = checkStart(text)
    assert.equal(problems.length, 1, name)
    assert.match(problems[0], /export const startInstance = createStart\(\(\) => \(\{/, name)
    assert.match(problems[0], /不用别名/, name)
  }
})
