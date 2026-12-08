import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { findPlaceholders } from './check-legal-placeholders.mjs'

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'legal-'))
  for (const [p, body] of Object.entries(files)) {
    const full = join(root, 'apps/web/content/legal', p)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, body)
  }
  return root
}

test('底稿原句被拦住（含多站点子目录、跨行）', () => {
  const root = project({
    'zh/privacy.mdx': '# 隐私\n\n> 本页为模板示例，发布前请由法律专业人士审阅。\n',
    'east/zh/terms.mdx': '> 本页为模板示例，\n> 发布前请由法律专业人士审阅。\n',
    'en/refund.mdx':
      '# Refund\n\n> This\n\n> is a template.\n\n> Review it with a legal\n> professional before publishing.\n',
    'en/privacy.mdx': '# Privacy\n\nWe collect your email.\n',
  })
  const found = findPlaceholders(root)
  assert.equal(found.length, 3)
  assert.ok(found.some((p) => p.startsWith('apps/web/content/legal/east/zh/terms.mdx:1')))
  // 提示被拆散到多行、中间夹空行时，报告开头那一行
  assert.ok(found.some((p) => p.startsWith('apps/web/content/legal/en/refund.mdx:3:')))
})

test('正文里别的说法一律不管', () => {
  const root = project({
    'en/terms.mdx':
      'This is a template, which you may reuse.\n\nIf this is a template, select the original.\n',
    'zh/terms.mdx': '您上传的模板示例和其他素材仍归您所有。\n',
    'en/privacy.mdx': '# Privacy\n\nWe collect your email.\n',
  })
  assert.deepEqual(findPlaceholders(root), [])
})

test('母版自己的法律页没有占位提示', () => {
  assert.deepEqual(findPlaceholders(fileURLToPath(new URL('..', import.meta.url))), [])
})
