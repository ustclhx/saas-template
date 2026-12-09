import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const GROWTH = fileURLToPath(new URL('..', import.meta.url))

/**
 * 模板专属标识（模板生产域名、证据库、维护者账号等）与 create-project.verify.test.mjs 共用一份清单。
 * 清单文件是模板专属，不进衍生项目；衍生项目中对应用例跳过（衍生项目自己的域名不属于这份清单）。
 */
const templateIdentifiersModule = new URL('../../lib/template-identifiers.mjs', import.meta.url)
const TEMPLATE_ONLY = existsSync(templateIdentifiersModule)
  ? (await import(templateIdentifiersModule.href)).TEMPLATE_ONLY_IDENTIFIERS
  : null
const templateOnlySkip = TEMPLATE_ONLY ? false : '衍生项目不含模板专属标识清单'

/**
 * 生成器（create-project.mjs 的 replacements）把模板标识改写成新项目的值：模板 app.url 与支持邮箱、
 * 包名、品牌名、包 scope 与其 `-`/`_` 前缀。测试与夹具里出现这些写法，衍生项目里期望值就会被改掉而失败。
 * 正则故意不写成原文（转义或字符类），本文件自己不会被生成器改写。
 */
const TEMPLATE_IDENTIFIERS = [
  /https:\/\/example\.com/,
  /support@example\.com/,
  /saas[-_]/i,
  /@saas[/]/,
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

function findIdentifiers(files, patterns, root = GROWTH) {
  const found = []
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (patterns.some((pattern) => pattern.test(line)))
        found.push(`${relative(root, file)}:${i + 1}: ${line.trim()}`)
    })
  }
  return found
}

describe('衍生项目可直接运行', () => {
  it('测试与夹具不含会被生成器改写的模板标识', () => {
    const files = testFiles(GROWTH)
    assert.ok(files.length > 10)
    assert.deepEqual(
      findIdentifiers(files, TEMPLATE_IDENTIFIERS),
      [],
      '改用 example.org 等不会被生成器改写的写法',
    )
  })

  it('测试与夹具不含模板专属标识（与 create-project:verify 同一清单）', {
    skip: templateOnlySkip,
  }, () => {
    const files = testFiles(GROWTH)
    assert.ok(files.length > 10)
    assert.deepEqual(
      findIdentifiers(files, [TEMPLATE_ONLY]),
      [],
      '模板生产域名、证据库等会原样复制进新项目，改用 example.org 等通用写法',
    )
  })
})

describe('守护扫描本身', () => {
  // 命中样例在运行时拼出，本文件自己不含被拦截的写法。
  const generatorHit = ['https://example', 'com'].join('.')
  const templateOnlyHit = ['https://app', 'ezarouter', 'cc'].join('.')

  function withFiles(files, run) {
    const dir = mkdtempSync(join(tmpdir(), 'growth-guard-'))
    try {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(dir, name, '..'), { recursive: true })
        writeFileSync(join(dir, name), text)
      }
      return run(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('扫描测试、假实现与夹具文件，不扫被测源码', () => {
    withFiles(
      {
        'steps/a.test.mjs': `const ok = 'https://app.example.org'\nconst url = '${generatorHit}'\n`,
        'steps/b.fakes.mjs': `export const zone = '${generatorHit}'\n`,
        'steps/c.fixtures.json': `{ "url": "${generatorHit}" }\n`,
        'steps/source.mjs': `export const url = '${generatorHit}'\n`,
      },
      (dir) => {
        const files = testFiles(dir)
          .map((file) => relative(dir, file))
          .sort()
        assert.deepEqual(files, ['steps/a.test.mjs', 'steps/b.fakes.mjs', 'steps/c.fixtures.json'])
        assert.deepEqual(
          findIdentifiers(testFiles(dir), TEMPLATE_IDENTIFIERS, dir).map(
            (hit) => hit.split(': ')[0],
          ),
          ['steps/a.test.mjs:2', 'steps/b.fakes.mjs:1', 'steps/c.fixtures.json:1'],
        )
      },
    )
  })

  it('模板专属标识：命中模板生产域名，不误报 example.org', { skip: templateOnlySkip }, () => {
    withFiles(
      {
        'a.test.mjs': `const committed = '${templateOnlyHit}'\nconst other = 'https://other.example.org'\n`,
      },
      (dir) => {
        assert.deepEqual(
          findIdentifiers(testFiles(dir), [TEMPLATE_ONLY], dir).map((hit) => hit.split(': ')[0]),
          ['a.test.mjs:1'],
        )
      },
    )
  })
})
