import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseJsonc } from '../../../scripts/production/check-wrangler-envs.mjs'
import { findConfigProblems, findRoutingProblems, patternsOverlap } from './check-static-routing.ts'

const { assets } = parseJsonc(
  readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
) as { assets: { html_handling: string; run_worker_first: string[] } }
const withRules = (...rules: string[]) => ({
  ...assets,
  run_worker_first: [...assets.run_worker_first, ...rules],
})

describe('静态文件与 Worker 的分工', () => {
  it('仓库配置通过：静态文件直出，页面、站点图标、文本文件先到 Worker', () => {
    expect(
      findRoutingProblems(assets, [
        '/assets/main-Ab3_x-9Z.js',
        '/og/zh/%E5%85%AB%E5%AD%97.png',
        '/fonts/share-card/INTER-LICENSE',
        '/index.html',
        '/zh/%E5%85%AB%E5%AD%97.html',
        '/favicon.ico',
        '/ads.txt',
        '/_headers',
      ]),
    ).toEqual([])
  })

  it('没登记的文件报错，写明加到哪里；登记后通过', () => {
    const files = ['/images/logo.png']
    const [problem] = findRoutingProblems(assets, files)
    expect(problem).toContain('/images/logo.png')
    expect(problem).toContain('src/server/static-files.ts 的 STATIC_FILES')
    expect(problem).toContain('run_worker_first')
    expect(findRoutingProblems(assets, files, ['/images/*'])).toEqual([])
    expect(findRoutingProblems(withRules('/images/*'), files)).toEqual([])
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

  it('html_handling 不是 none、规则不是列表时报错；某个环境另写了 assets 一样检查', () => {
    const { html_handling: _, ...auto } = assets
    expect(findRoutingProblems(auto).join()).toContain('html_handling')
    expect(findRoutingProblems({ ...assets, run_worker_first: true })).toHaveLength(1)
    expect(findConfigProblems({ assets, env: { staging: {} } })).toEqual([])
    expect(
      findConfigProblems({ assets, env: { production: { assets: withRules('!/og/*') } } }).join(),
    ).toMatch(/production\].*!\/og\/\*/)
  })

  it('规则重叠按两边的通配符判断', () => {
    expect(patternsOverlap('/*.css', '/assets/*')).toBe(true)
    expect(patternsOverlap('/fonts/a*', '/fonts/share-card/*')).toBe(false)
    expect(patternsOverlap('/favicon.ico', '/og/*')).toBe(false)
  })
})
