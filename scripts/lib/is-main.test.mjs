import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { isMain } from './is-main.mjs'

// 不对 tmpdir() 取真实路径：macOS 上它本身就在 /var 符号链接下，正好覆盖调用方的真实场景
const root = mkdtempSync(join(tmpdir(), 'is-main 入口 '))
after(() => rmSync(root, { recursive: true, force: true }))

const dir = join(root, '含 空格 与中文')
mkdirSync(dir)
const helper = pathToFileURL(join(import.meta.dirname, 'is-main.mjs')).href
const probe = join(dir, '探针 脚本.mjs')
writeFileSync(
  probe,
  `import { isMain } from ${JSON.stringify(helper)}\nconsole.log(\`probe:\${isMain(import.meta.url)}\`)\n`,
)

function run(file) {
  const result = spawnSync(process.execPath, [file], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

test('含空格和中文的路径直接运行时返回 true', () => {
  assert.equal(run(probe), 'probe:true')
})

test('经符号链接的文件或目录直接运行时返回 true', () => {
  const linkedFile = join(root, '链接 文件.mjs')
  symlinkSync(probe, linkedFile)
  assert.equal(run(linkedFile), 'probe:true')
  const linkedDir = join(root, '链接 目录')
  symlinkSync(dir, linkedDir)
  assert.equal(run(join(linkedDir, '探针 脚本.mjs')), 'probe:true')
})

test('被 import 而不是直接运行时返回 false', () => {
  const importer = join(dir, '导入方.mjs')
  writeFileSync(importer, `import ${JSON.stringify(pathToFileURL(probe).href)}\n`)
  assert.equal(run(importer), 'probe:false')
})

test('argv[1] 缺失或指向不存在的文件时返回 false', () => {
  const url = pathToFileURL(probe).href
  assert.equal(isMain(url, undefined), false)
  assert.equal(isMain(url, ''), false)
  assert.equal(isMain(url, join(dir, '不存在.mjs')), false)
  // 默认参数读取 process.argv[1]：node --test 下它是测试运行器自身，不是探针
  assert.equal(isMain(url), false)
})
