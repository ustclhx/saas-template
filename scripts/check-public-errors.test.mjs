import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkSources } from './check-public-errors.mjs'

const FILE = 'apps/web/src/features/demo/demo.functions.ts'
const check = (code, allow = {}) => checkSources({ [FILE]: code }, allow)
const catching = (body) =>
  `export async function run() { try { await go() } catch (error) { ${body} } }`

test('未判断是否公开就交出错误内容时报错', () => {
  for (const body of [
    'return { ok: false, message: error.message }',
    'return { ok: false, detail: String(error) }',
    'return { ok: false, detail: error.stack }',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 源码文本
    'throw new Error(`failed: ${error}`)',
    'log.warn("demo.failed", { error: error.message })',
    'if (!(error instanceof AppError)) throw error; return { ok: false, error: error.code }',
    'if (error instanceof AppError) return Response.json({ code: error.code })',
  ])
    assert.equal(check(catching(body)).length, 1, body)
  assert.equal(check('const text = (error: unknown) => (error as Error, String(error))').length, 1)
  assert.equal(check("export const run = () => { throw 'failed' }").length, 1)
  assert.equal(check("export const run = () => { throw { code: 'X' } }").length, 1)
  assert.equal(check("export const run = () => Promise.reject('failed')").length, 1)
  assert.equal(
    checkSources({ 'apps/web/src/routes/demo.tsx': "const load = () => { throw 'failed' }" }, {})
      .length,
    1,
  )
})

test('判断过、只比较错误码或记日志时通过', () => {
  for (const body of [
    'if (!isPublicAppError(error)) throw error; return { ok: false, error: error.code, message: error.message }',
    "if (error instanceof AppError && error.code === 'GONE') return null; throw error",
    'log.error("demo.failed", { error }); throw error',
    'log.warn("demo.failed", { code: error.code }); return null',
  ])
    assert.deepEqual(check(catching(body)), [], body)
})

test('只查服务端源码；登记过的文件放行，不再需要的登记要删', () => {
  const leak = catching('return { message: error.message }')
  for (const path of ['apps/web/src/demo.test.ts', 'apps/web/src/demo.tsx', 'scripts/demo.ts'])
    assert.deepEqual(checkSources({ [path]: leak }, {}), [], path)
  assert.deepEqual(check(leak, { [FILE]: '原因' }), [])
  assert.match(check('export const ok = 1', { [FILE]: '原因' })[0], /ALLOW 删掉/)
})

test('start.ts 必须先注册统一出口', () => {
  const start = (code) => checkSources({ 'apps/web/src/start.ts': code }, {})
  assert.deepEqual(start('createStart(() => ({ serializationAdapters: [serverErrors] }))'), [])
  assert.equal(start('createStart(() => ({}))').length, 1)
  assert.equal(
    start('createStart(() => ({ serializationAdapters: [other, serverErrors] }))').length,
    1,
  )
})
