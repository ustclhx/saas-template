import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findEscapes } from './check-rename-escapes.mjs'

// 命中样例在运行时拼出，本文件自己不含被拦截的写法，生成器改名后也照常通过。
const bs = '\\'

test('四种改名前缀被反斜杠转义时报出位置', () => {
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

test('原文写法、字符类与其他 scope 不报', () => {
  assert.deepEqual(
    findEscapes(
      [
        ['a.ts', "noExternals: [new RegExp('^@demo/')]"],
        ['b.sh', "where datname ~ '^demo_wt_'"],
        ['c.ts', 'const guard = /@demo[/]/'],
        ['d.ts', `const other = /@other${bs}//`],
      ],
      'demo',
    ),
    [],
  )
})
