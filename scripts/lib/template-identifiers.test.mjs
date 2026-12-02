import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { after, describe, it } from 'node:test'
import { createProject } from '../create-project.mjs'
import { TEMPLATE_ONLY_IDENTIFIERS } from './template-identifiers.mjs'

// 模板专属测试（templateOnly），随 pnpm check 运行：在临时目录真实生成副本，扫描每个复制出的文本文件。
// 与 create-project.verify.test.mjs 的第一步相同，但不安装依赖、不构建，约 1–2 秒，模板专属标识在 check 阶段就能发现。

describe('模板专属标识清单', () => {
  it('命中模板专属写法', () => {
    for (const sample of [
      'see docs/runbooks/evidence/2026-12-03.md',
      'git clone git@github.com:owner/saas-template-evidence.git',
      'ssh product-res-ecs',
      'account 170a06d37ad50396b19943eb6b77a21d',
      'https://app.ezarouter.cc/api/health',
      'github.com/ustclhx/saas-template',
      '/Users/hxlee/workspace/saas-template',
    ])
      assert.match(sample, TEMPLATE_ONLY_IDENTIFIERS, sample)
  })

  it('不误报通用写法', () => {
    for (const sample of [
      'https://app.example.org',
      'docs/runbooks/sentry.md',
      'ezarouter-cc',
      'ghcr.io/validation-owner/demo',
      '/Users/someone/workspace',
      '170a06d3',
    ])
      assert.doesNotMatch(sample, TEMPLATE_ONLY_IDENTIFIERS, sample)
  })
})

describe('生成器复制进新项目的文件', () => {
  const tempRoot = mkdtemp(join(tmpdir(), 'template-identifiers-'))
  after(async () => rm(await tempRoot, { recursive: true, force: true }))

  async function scan(target) {
    const found = []
    let files = 0
    async function walk(folder) {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name)
        const projectPath = relative(target, path)
        if (entry.isDirectory()) {
          await walk(path)
          continue
        }
        // 基准记录逐字段登记来源仓库，由 verify 单独校验，与那里的处理一致。
        if (!entry.isFile() || projectPath === '.template-base.json') continue
        const content = await readFile(path)
        if (content.includes(0)) continue
        files++
        content
          .toString()
          .split('\n')
          .forEach((line, i) => {
            if (TEMPLATE_ONLY_IDENTIFIERS.test(line))
              found.push(`${projectPath}:${i + 1}: ${line.trim().slice(0, 160)}`)
          })
      }
    }
    await walk(target)
    return { found, files }
  }

  // Cloudflare 显式开启全部插件覆盖最多的文件；selfhost 覆盖自托管专属的改写。
  for (const scenario of [
    { target: 'cloudflare', locale: 'en', plugins: 'studio,agents' },
    { target: 'selfhost', locale: 'zh' },
  ]) {
    it(`${scenario.target} 副本不含模板专属标识`, async () => {
      const name = `identifier-scan-${scenario.target}`
      const { target } = await createProject({
        ...scenario,
        name,
        domain: `${name}.example`,
        output: join(await tempRoot, name),
      })
      const { found, files } = await scan(target)
      assert.ok(files > 1000, `只扫描到 ${files} 个文本文件`)
      assert.deepEqual(
        found,
        [],
        '改用 example.org 等通用写法；模板维护资料放进 templateOnly 或 templateOnlyDirectories',
      )
    })
  }
})
