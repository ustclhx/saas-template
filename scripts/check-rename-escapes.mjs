// 生成器（create-project.mjs）按原文改写包 scope 及其前缀：`@<scope>/`、`<scope>-`、`<scope>_`、`<SCOPE>_`。
// 带反斜杠转义的写法（正则里的 `@<scope>\/`、SQL LIKE 里的 `<scope>\_`）不是原文，生成器不改，
// 新项目里它们仍指向模板的旧名，而旁边的字符串已改成新名：测试断言对不上、打包与清理规则匹配不到新包名。
// scope 从 packages/shared 的包名读取，衍生项目里检查的就是它自己的新 scope。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isMain } from './lib/is-main.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

export const MESSAGE =
  '生成器只改写原文的包 scope，带反斜杠转义的写法不会改名，新项目里会继续指向旧 scope。' +
  "正则改用 new RegExp('^@scope/') 这类字符串写法或直接比较字符串，SQL 的 LIKE 改用 ~ '^scope_' 等不需要转义的写法"

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 由 scope（不含 @）拼出四种改名前缀被反斜杠转义后的匹配式。 */
export function escapedScopePattern(scope) {
  const forms = [
    [`@${scope}`, '/'],
    [scope, '-'],
    [scope, '_'],
    [scope.toUpperCase(), '_'],
  ]
  return new RegExp(
    forms.map(([head, sep]) => `${escapeRegExp(head)}\\\\+${escapeRegExp(sep)}`).join('|'),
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

function repoFiles() {
  return execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean)
}

if (isMain(import.meta.url)) {
  const name = JSON.parse(readFileSync(`${ROOT}packages/shared/package.json`, 'utf8')).name
  const scope = name.split('/')[0].slice(1)
  const files = []
  for (const path of repoFiles()) {
    let content
    try {
      content = readFileSync(`${ROOT}${path}`)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (!content.includes(0)) files.push([path, content.toString()])
  }
  const found = findEscapes(files, scope)
  if (found.length) {
    console.error(`${MESSAGE}\n${found.join('\n')}`)
    process.exit(1)
  }
  console.log(`包 scope 转义写法检查通过：${files.length} 个文件`)
}
