// 生成器（create-project.mjs）按原文改写包 scope 及其前缀（规则见 scripts/lib/scope-prefixes.mjs）。
// 带反斜杠转义的写法（正则里转义斜杠、SQL LIKE 里转义下划线）不是原文，生成器不改，
// 新项目里它们仍指向模板的旧名，而旁边的字符串已改成新名：测试断言对不上、打包与清理规则匹配不到新包名。
// scope 从 packages/shared 的包名读取，衍生项目里检查的就是它自己的新 scope。
// 与生成器一样只看仓库内的普通文本文件：符号链接不跟随（生成器也不复制链接），二进制文件跳过。
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from './lib/is-main.mjs'
import { scopePrefixes } from './lib/scope-prefixes.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

export const MESSAGE =
  '生成器只改写原文的包 scope，带反斜杠转义的写法不会改名，新项目里会继续指向旧 scope。' +
  "正则改用由含原文 scope 的字符串变量拼出的 new RegExp，或直接比较字符串；SQL 的 LIKE 改用 ~ '^scope_' 等不需要转义的写法"

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 由 scope（不含 @）拼出各改名前缀被反斜杠转义后的匹配式。 */
export function escapedScopePattern(scope) {
  return new RegExp(
    scopePrefixes(scope)
      .map(([head, separator]) => `${escapeRegExp(head)}\\\\+${escapeRegExp(separator)}`)
      .join('|'),
  )
}

export function findEscapes(files, scope) {
  const pattern = escapedScopePattern(scope)
  const found = []
  for (const [path, text] of files) {
    text.split('\n').forEach((line, i) => {
      if (pattern.test(line)) found.push(`${path}:${i + 1}: ${line.trim()}`)
    })
  }
  return found
}

/**
 * 仓库内的普通文本文件：路径上任一级是符号链接（文件或目录，含已跟踪目录被换成链接）都不读，
 * 与生成器逐层 lstat 的边界相同；已删除、目录（子模块）与二进制文件也跳过。
 */
export function readRepoFiles(root, paths) {
  const files = []
  for (const path of paths) {
    const parts = path.split('/')
    let stat
    try {
      for (let i = 1; i <= parts.length; i++) {
        stat = lstatSync(join(root, ...parts.slice(0, i)))
        if (stat.isSymbolicLink()) break
      }
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw error
    }
    if (!stat?.isFile()) continue
    const full = join(root, path)
    const content = readFileSync(full)
    if (!content.includes(0)) files.push([path, content.toString()])
  }
  return files
}

if (isMain(import.meta.url)) {
  const name = JSON.parse(readFileSync(join(ROOT, 'packages/shared/package.json'), 'utf8')).name
  const scope = name.split('/')[0].slice(1)
  const paths = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean)
  const files = readRepoFiles(ROOT, paths)
  const found = findEscapes(files, scope)
  if (found.length) {
    console.error(`${MESSAGE}\n${found.join('\n')}`)
    process.exit(1)
  }
  console.log(`包 scope 转义写法检查通过：${files.length} 个文件`)
}
