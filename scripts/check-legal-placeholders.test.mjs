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

test('带模板占位提示的法律页被拦住（含多站点子目录和各语言）', () => {
  const root = project({
    'zh/privacy.mdx': '# 隐私\n\n> 本页为模板示例，发布前请由法律专业人士审阅。\n',
    'east/zh-Hant/terms.mdx': '> 本頁為範本示例\n',
    'en/refund.mdx':
      '> This is a template. Review it with a legal professional before publishing.\n',
    'en/privacy.mdx': '# Privacy\n\nWe collect your email.\n',
  })
  const found = findPlaceholders(root)
  assert.equal(found.length, 3)
  assert.ok(found.some((p) => p.startsWith('apps/web/content/legal/east/zh-Hant/terms.mdx:1')))
})

test('正式法律页通过', () => {
  const root = project({ 'en/privacy.mdx': '# Privacy\n\nWe collect your email.\n' })
  assert.deepEqual(findPlaceholders(root), [])
})

test('母版自己的法律页没有占位提示', () => {
  assert.deepEqual(findPlaceholders(fileURLToPath(new URL('..', import.meta.url))), [])
})

test('跨行的英文声明、繁中「本頁為範例」、法语声明都能认出；正文里的「模板示例」不误伤', () => {
  const root = project({
    'en/terms.mdx':
      '> This is a template.\n> Review it with a legal professional\n> before publishing.\n',
    'zh-Hant/privacy.mdx': '> 本頁為範例，發布前請審閱。\n',
    'fr/privacy.mdx': '> Ceci est un modèle.\n',
    'zh/terms.mdx': '## 内容归属\n\n您上传的模板示例和其他素材仍归您所有。\n',
  })
  const found = findPlaceholders(root)
  assert.equal(found.length, 3)
  assert.ok(!found.some((p) => p.includes('zh/terms.mdx')))
})

test('中文声明拆成两行也能认出；英文正文里的 template 一词不误伤', () => {
  const root = project({
    'zh-Hant/terms.mdx': '> 本頁為\n> 範例，發布前請審閱。\n',
    'en/terms.mdx': 'This is a template marketplace where you can buy designs.\n',
  })
  const found = findPlaceholders(root)
  assert.equal(found.length, 1)
  assert.ok(found[0].startsWith('apps/web/content/legal/zh-Hant/terms.mdx:1'))
})

test('韩文声明照常认出；英文段落中间的 this is a template 不误伤', () => {
  const root = project({
    'ko/privacy.mdx': '> 이 페이지는 템플릿입니다.\n',
    'en/terms.mdx': 'If this is a template, select the original file instead.\n\nThis is a template, which you may reuse.\n',
  })
  const found = findPlaceholders(root)
  assert.equal(found.length, 1)
  assert.ok(found[0].startsWith('apps/web/content/legal/ko/privacy.mdx:1'))
})
