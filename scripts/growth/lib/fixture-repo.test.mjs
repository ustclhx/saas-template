import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkEnvs, parseJsonc } from '../../production/check-wrangler-envs.mjs'
import { FIXTURE_WRANGLER } from './fixture-repo.mjs'

const GROWTH = fileURLToPath(new URL('..', import.meta.url))

/**
 * 生成器（create-project.mjs 的 replacements）把模板标识改写成新项目的值：模板 app.url 与支持邮箱、
 * 包名、品牌名、包 scope 与其 `-`/`_` 前缀。测试与夹具里出现这些写法，衍生项目里期望值就会被改掉而失败。
 * 正则故意不写成原文（转义或字符类），本文件自己不会被生成器改写。
 */
const TEMPLATE_IDENTIFIERS = [
  /https:\/\/example\.com/,
  /support@example\.com/,
  /saas[-_]/i,
  /@saas\//,
  /My[A]pp/,
  /SaaS [Tt]emplate/,
]

/** 测试、假实现与夹具文件；被测源码不在此列（源码改名是生成器的本意）。 */
function testFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return testFiles(path)
    return /\.test\.mjs$|\.fakes\.mjs$|fixtures?[.-]/.test(entry.name) ? [path] : []
  })
}

describe('夹具仓库', () => {
  it('夹具 wrangler.jsonc 自身通过 check-wrangler-envs', () => {
    assert.deepEqual(checkEnvs('web', parseJsonc(FIXTURE_WRANGLER)), [])
  })

  it('测试与夹具不含会被生成器改写的模板标识', () => {
    const files = testFiles(GROWTH)
    assert.ok(files.length > 10)
    const found = []
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (TEMPLATE_IDENTIFIERS.some((pattern) => pattern.test(line)))
          found.push(`${relative(GROWTH, file)}:${i + 1}: ${line.trim()}`)
      })
    }
    assert.deepEqual(found, [], '改用 example.org 等不会被生成器改写的写法')
  })
})
