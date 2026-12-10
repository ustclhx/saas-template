#!/usr/bin/env node
// 升级说明里给站长复制的核验 SQL，与测试实际执行的 packages/db/sql/*.sql 必须一致。
// 文件首行 `-- 升级核验：<名字>（<版本说明>）` 是稳定标识：说明里首行完全相同的 sql 代码块须与文件逐字相同
// （去掉代码块的统一缩进），且至少有一份说明收录它。发版时草稿改名、并入版本说明都不影响。
// 以后改了 SQL 而旧版本说明要保留原样时，改首行的版本说明，旧说明的代码块就不再参与比对。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from './lib/is-main.mjs'

const MARK = /^-- 升级核验：\S/

function sqlBlocks(markdown) {
  return [...markdown.matchAll(/^([ \t]*)```sql\n([\s\S]*?)\n[ \t]*```/gm)].map(
    ([, indent, body]) =>
      `${body
        .split('\n')
        .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
        .join('\n')}\n`,
  )
}

/** @param {{ sql: Record<string, string>, docs: Record<string, string> }} input */
export function checkUpgradeSql({ sql, docs }) {
  const errors = []
  for (const [file, text] of Object.entries(sql)) {
    const header = text.split('\n')[0]
    if (!MARK.test(header)) continue
    let copies = 0
    for (const [doc, markdown] of Object.entries(docs)) {
      for (const block of sqlBlocks(markdown)) {
        if (block.split('\n')[0] !== header) continue
        copies += 1
        if (block !== text)
          errors.push(
            `${doc}：「${header}」的代码块与 ${file} 不一致。改 SQL 时两处一起改，或把说明里的代码块换成文件全文`,
          )
      }
    }
    if (copies === 0)
      errors.push(
        `${file}：没有升级说明收录首行为「${header}」的 sql 代码块。把文件全文放进对应升级说明的验证步骤`,
      )
  }
  return errors
}

function readDir(dir, ext) {
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.endsWith(ext))
      .map((name) => [join(dir, name), readFileSync(join(dir, name), 'utf8')]),
  )
}

if (isMain(import.meta.url)) {
  const errors = checkUpgradeSql({
    sql: readDir('packages/db/sql', '.sql'),
    docs: readDir('docs/upgrades', '.md'),
  })
  for (const error of errors) console.error(error)
  if (errors.length > 0) process.exit(1)
}
