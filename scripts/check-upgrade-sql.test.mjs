import assert from 'node:assert/strict'
import test from 'node:test'
import { checkUpgradeSql } from './check-upgrade-sql.mjs'

const file = '-- 升级核验：demo（版本 1）\nselect 1;\n'
const doc = (body) => `## 验证\n\n1. 跑：\n\n   \`\`\`sql\n${body}\n   \`\`\`\n`

test('说明里缩进的代码块与文件一致时通过', () => {
  const body = '   -- 升级核验：demo（版本 1）\n   select 1;'
  assert.deepEqual(checkUpgradeSql({ sql: { 'a.sql': file }, docs: { 'x.md': doc(body) } }), [])
})

test('代码块被单独改过时报错', () => {
  const body = '   -- 升级核验：demo（版本 1）\n   select 2;'
  const errors = checkUpgradeSql({ sql: { 'a.sql': file }, docs: { 'x.md': doc(body) } })
  assert.equal(errors.length, 1)
  assert.match(errors[0], /不一致/)
})

test('没有说明收录时报错；首行版本不同的旧说明不参与比对', () => {
  const old = '   -- 升级核验：demo（版本 0）\n   select 0;'
  const errors = checkUpgradeSql({ sql: { 'a.sql': file }, docs: { 'old.md': doc(old) } })
  assert.equal(errors.length, 1)
  assert.match(errors[0], /没有升级说明收录/)
})

test('没有稳定标识的 SQL 文件不检查', () => {
  assert.deepEqual(checkUpgradeSql({ sql: { 'b.sql': 'select 1;\n' }, docs: {} }), [])
})
