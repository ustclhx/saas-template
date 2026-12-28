import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseJsonc } from '../../../scripts/production/check-wrangler-envs.mjs'
import { isStaticFile } from '../src/server/static-files.ts'
import {
  findConfigMismatches,
  findConfigProblems,
  findFileProblems,
  findRoutingProblems,
  patternsOverlap,
} from './check-static-routing.ts'

const { assets } = parseJsonc(
  readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
) as { assets: { binding: string; html_handling: string; run_worker_first: string[] } }
const withRules = (...rules: string[]) => ({
  ...assets,
  run_worker_first: [...assets.run_worker_first, ...rules],
})

const rules = assets.run_worker_first

describe('assets 配置', () => {
  it('仓库配置通过', () => {
    expect(findRoutingProblems(assets)).toEqual([])
  })

  it.each(['!/assets/*', '!/assets/*.css', '!/fonts/*', '!/images/*', '!/e2e/*'])(
    '`!` 排除规则一律报错：%s',
    (rule) => {
      const problems = findRoutingProblems(withRules(rule))
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain(`${rule}：`)
      expect(problems[0]).toContain('删掉这条')
    },
  )

  it.each(['/*', '/assets/*', '/assets/*.js', '/fonts/*', '/og/zh/*', '/*.png'])(
    '先到 Worker 的写法碰到登记的静态文件时报错：%s',
    (rule) => {
      const problems = findRoutingProblems(withRules(rule))
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain(`${rule} 碰到`)
    },
  )

  it('登记的中文路径与编码后的规则按同一写法比较', () => {
    expect(findRoutingProblems(withRules('/%E5%9B%BE/*'), ['/图/*']).join()).toContain('碰到')
  })

  it.each([
    ['binding', 'FILES'],
    ['html_handling', undefined],
    ['not_found_handling', 'single-page-application'],
  ])('%s 不对时报错', (key, value) => {
    const problems = findRoutingProblems({ ...assets, [key]: value })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain(`assets.${key} 应`)
  })

  it('规则不是列表时报错；某个环境另写了 assets 一样检查', () => {
    expect(findRoutingProblems({ ...assets, run_worker_first: true })).toHaveLength(1)
    expect(findConfigProblems({ assets, env: { staging: {} } })).toEqual([])
    expect(
      findConfigProblems({ assets, env: { production: { assets: withRules('!/og/*') } } }).join(),
    ).toMatch(/production\].*!\/og\/\*/)
  })

  it('前置与主 Worker 按每个环境实际生效的规则比较，只有环境里不同也报出环境名', () => {
    const env = { staging: {}, production: {} }
    const same = { ...env, staging: { assets } }
    expect(findConfigMismatches({ assets, env }, { assets, env: same })).toEqual([])
    const shorter = { ...assets, run_worker_first: assets.run_worker_first.slice(1) }
    const problems = findConfigMismatches(
      { assets, env },
      { assets, env: { ...env, staging: { assets: shorter } } },
    )
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('[staging]')
  })

  it('规则重叠按两边的通配符判断，星号多也不变慢', () => {
    expect(patternsOverlap('/*.css', '/assets/*')).toBe(true)
    expect(patternsOverlap('/a*', '/a')).toBe(true)
    expect(patternsOverlap('/fonts/a*', '/fonts/share-card/*')).toBe(false)
    expect(patternsOverlap('/favicon.ico', '/og/*')).toBe(false)
    const many = `/project/${'*a'.repeat(40)}`
    expect(patternsOverlap(`${many}x`, `${many}y`)).toBe(false)
  })
})

describe('构建产物的文件', () => {
  it('静态文件、页面、站点图标、文本文件都有归属', () => {
    const files = [
      '/assets/main-Ab3_x-9Z.js',
      '/og/zh/八字.png',
      '/fonts/share-card/INTER-LICENSE',
      '/index.html',
      '/zh/八字.html',
      '/favicon.ico',
      '/ads.txt',
      '/_headers',
      '/.assetsignore',
    ]
    expect(findFileProblems(files, rules)).toEqual([])
  })

  it('没登记的文件报错，写明加到哪里；登记后通过', () => {
    const files = ['/images/logo.png']
    const [problem] = findFileProblems(files, rules)
    expect(problem).toContain('/images/logo.png')
    expect(problem).toContain('src/server/static-files.ts 的 STATIC_FILES')
    expect(problem).toContain('run_worker_first')
    expect(findFileProblems(files, rules, { registered: ['/images/*'] })).toEqual([])
    expect(findFileProblems(files, [...rules, '/images/*'])).toEqual([])
  })

  it.each([
    ['中文', '/images/中.png', '/images/%E4%B8%AD.png'],
    ['保留字符', '/images/a+b.png', '/images/a%2Bb.png'],
  ])('%s：登记写解码后的路径，与运行时一致', (_, file, encoded) => {
    const request = new Request(`https://a.example${encoded}`)
    expect(isStaticFile(request, [file])).toBe(true)
    expect(isStaticFile(request, [encoded])).toBe(false)
    expect(findFileProblems([file], [], { registered: [file] })).toEqual([])
    expect(findFileProblems([file], [], { registered: [encoded] })).toHaveLength(1)
    expect(findFileProblems([file], [encoded])).toEqual([])
  })

  it('有 _redirects 时报错，要求移到项目闸门', () => {
    expect(findFileProblems(['/_redirects'], rules)).toEqual([
      expect.stringContaining('src/front/project.ts'),
    ])
  })

  it.each(['/.dev.vars', '/wrangler.json'])('%s 没被 .assetsignore 排除时报错', (file) => {
    const problems = (assetsIgnore: string) => findFileProblems([file], rules, { assetsIgnore })
    expect(problems('wrangler.json\n.dev.vars\n')).toEqual([])
    for (const broken of ['', '*.psdwrangler.json\n', `${file.slice(1)}\n!*.json\n`])
      expect(problems(broken).join()).toContain(`${file} 会被公开`)
  })

  it.each([
    ['只登记 /item', rules, ['/item']],
    ['/item 先到 Worker', [...rules, '/item'], []],
    ['都没登记', [], []],
  ])('同名的 X 与 X.html 报错：%s', (_, workerRules, registered) => {
    const problems = findFileProblems(['/item', '/item.html'], workerRules, { registered })
    expect(problems[0]).toMatch(/\/item 与 \/item\.html 同名.*改名/)
  })
})
