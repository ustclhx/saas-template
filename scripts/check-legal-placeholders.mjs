#!/usr/bin/env node
// 法律页（隐私政策、服务条款、退款政策等）不能带「模板示例」这类占位提示上线。
// 扫描 apps/web/content/legal 下所有语言（含多站点子目录），发现就失败并指出文件和行。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from './lib/is-main.mjs'

// 只拦母版底稿里那几句固定的提示原文（逐字），正文里别的说法一律不管。
// 母版只在英文和中文底稿里放过这句；以后底稿加了别的语言的提示，就把原文逐字加进来。
export const MARKERS = [
  'This is a template. Review it with a legal professional before publishing.',
  '本页为模板示例，发布前请由法律专业人士审阅。',
]

function* walk(dir, errors) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch (error) {
    // 法律页目录不存在不算错（项目可以没有法律页）；其余读不了的要报出来，不能静默放过
    if (error?.code !== 'ENOENT') errors.push(`${dir}: 读不了（${error?.code ?? error}）`)
    return
  }
  for (const name of entries) {
    const p = join(dir, name)
    let isDir = false
    try {
      isDir = statSync(p).isDirectory()
    } catch (error) {
      errors.push(`${p}: 读不了（${error?.code ?? error}）`)
      continue
    }
    if (isDir) yield* walk(p, errors)
    else if (/\.(md|mdx)$/.test(name)) yield p
  }
}

/** 返回问题列表：「文件:行: 内容」；按段落合并换行后匹配，跨行的声明也能认出来 */
export function findPlaceholders(root) {
  const problems = []
  const errors = []
  for (const file of walk(join(root, 'apps/web/content/legal'), errors)) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      errors.push(`${relative(root, file)}: 读不了（${error?.code ?? error}）`)
      continue
    }
    // 整个文件去掉引用前缀和全部空白再比：只容许换行、空行、空格上的差异，文字必须逐字一致
    // 整个文件去掉引用前缀和全部空白再比：只容许换行、空行、空格上的差异，文字必须逐字一致。
    // 同时记下压缩后每个字来自第几行，用来报告提示开头所在的行
    let squeezed = ''
    const lineOf = []
    text.split('\n').forEach((raw, n) => {
      const chars = raw.replace(/^\s*>\s?/, '').replace(/\s+/g, '')
      squeezed += chars
      for (let k = 0; k < chars.length; k++) lineOf.push(n + 1)
    })
    for (const marker of MARKERS) {
      const at = squeezed.indexOf(marker.replace(/\s+/g, ''))
      if (at >= 0) problems.push(`${relative(root, file)}:${lineOf[at]}: ${marker}`)
    }
  }
  return [...errors, ...problems]
}

if (isMain(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const problems = findPlaceholders(root)
  if (problems.length) {
    console.error(
      '以下法律页仍包含模板示例提示，不能这样上线。请删除这些提示行，并确认正文已按本站实际情况修改（必要时请法律专业人士审阅）：',
    )
    for (const p of problems) console.error(`  ${p}`)
    process.exit(1)
  }
}
