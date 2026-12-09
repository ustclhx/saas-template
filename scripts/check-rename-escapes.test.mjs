import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { findEscapes, readRepoFiles } from './check-rename-escapes.mjs'

// 命中样例在运行时拼出，本文件自己不含被拦截的写法，生成器改名后也照常通过。
const bs = '\\'

test('各改名前缀被反斜杠转义时报出位置', () => {
  const found = findEscapes(
    [
      ['a.ts', `noExternals: [/^@demo${bs}//]`],
      ['b.sh', `where datname like 'demo${bs}_wt${bs}_%'`],
      ['c.ts', `const p = /demo${bs}-web/`],
      ['d.ts', `const s = new RegExp('DEMO${bs}${bs}_KEY')`],
    ],
    'demo',
  )
  assert.deepEqual(
    found.map((hit) => hit.split(': ')[0]),
    ['a.ts:1', 'b.sh:1', 'c.ts:1', 'd.ts:1'],
  )
})

test('带连字符的 scope：下划线前缀按生成器规则换成下划线后检查', () => {
  const found = findEscapes(
    [
      ['a.sql', `where datname like 'review_scope${bs}_wt${bs}_%'`],
      ['b.ts', `const key = 'REVIEW_SCOPE${bs}${bs}_KEY'`],
      ['c.ts', `const p = /@review-scope${bs}/ui/`],
      ['d.ts', `const p = /review-scope${bs}-web/`],
      ['e.sql', "where datname ~ '^review_scope_wt_'"],
    ],
    'review-scope',
  )
  assert.deepEqual(
    found.map((hit) => hit.split(': ')[0]),
    ['a.sql:1', 'b.ts:1', 'c.ts:1', 'd.ts:1'],
  )
})

test('原文写法、字符类与其他 scope 不报', () => {
  assert.deepEqual(
    findEscapes(
      [
        ['a.ts', "const workspaceScope = '@demo/'"],
        ['b.sh', "where datname ~ '^demo_wt_'"],
        ['c.ts', 'const guard = /@demo[/]/'],
        ['d.ts', `const other = /@other${bs}//`],
      ],
      'demo',
    ),
    [],
  )
})

test('只读仓库内普通文本文件：不跟随符号链接，跳过二进制与已删除文件', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rename-escapes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  writeFileSync(join(dir, 'outside.txt'), `/@demo${bs}//\n`)
  writeFileSync(join(repo, 'a.ts'), 'ok\n')
  writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 1, 2]))
  symlinkSync(join(dir, 'outside.txt'), join(repo, 'link.txt'))
  // 已跟踪目录被换成指向仓库外的链接：git 仍列出旧子路径，不能沿父目录链接读进去
  mkdirSync(join(dir, 'outside-dir'))
  writeFileSync(join(dir, 'outside-dir', 'leak.test.ts'), `/@demo${bs}//\n`)
  symlinkSync(join(dir, 'outside-dir'), join(repo, 'tests'))
  const files = readRepoFiles(repo, [
    'a.ts',
    'bin.dat',
    'link.txt',
    'tests/leak.test.ts',
    'gone.ts',
    'a.ts/x',
  ])
  assert.deepEqual(
    files.map(([path]) => path),
    ['a.ts'],
  )
  assert.deepEqual(findEscapes(files, 'demo'), [])
})
