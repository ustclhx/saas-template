#!/usr/bin/env node
// 法律页（隐私政策、服务条款、退款政策等）不能带「模板示例」这类占位提示上线。
// 扫描 apps/web/content/legal 下所有语言（含多站点子目录），发现就失败并指出文件和行。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from './lib/is-main.mjs'

export const MARKERS = [
  /This is a template\b/i,
  /Review it with a legal professional before publishing/i,
  /本页为模板示例/,
  /模板示例/,
  /本頁為範本示例/,
  /範本示例/,
  /テンプレート(の)?(サンプル|例)/,
  /템플릿 (예시|샘플)/,
  /Esta es una plantilla/i,
]

function* walk(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) yield* walk(p)
    else if (/\.(md|mdx)$/.test(name)) yield p
  }
}

export function findPlaceholders(root) {
  const problems = []
  for (const file of walk(join(root, 'apps/web/content/legal'))) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (MARKERS.some((m) => m.test(line)))
        problems.push(`${relative(root, file)}:${i + 1}: ${line.trim().slice(0, 80)}`)
    })
  }
  return problems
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
