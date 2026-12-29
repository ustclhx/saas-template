import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { frontSecurity } from '../../../scripts/build-front.ts'
import { geoPlan, robotsAllows } from '../../../scripts/check-geo.mjs'
import { analyzeLinkGraph, resolveLinkingConfig } from '../../../scripts/check-links-graph.mjs'
import { templateConfig } from '../../server/template-config.ts'
import { llmsTxt, robots, sitemap } from './crawlers.ts'
import { assertSeoPages, validateSeoPages } from './linking.ts'
import { localizedPath, privateMeta, type SeoPage } from './metadata.ts'
import { isPrivateRoute, localizedPrivatePaths, privatePathConflict } from './private-paths.ts'

// 项目清单默认为空：真正登记一条，才测得到它流进每一处
vi.mock('./private-paths.project.ts', () => ({ PROJECT_PRIVATE_PATHS: ['/create'] }))

const origin = 'https://example.com'
const { i18n } = templateConfig
const locale = i18n.defaultLocale
const other = i18n.enabled ? i18n.locales.find((item) => item !== locale) : undefined
const privatePaths = localizedPrivatePaths(i18n)
const page = (path: string, fields: Partial<SeoPage> = {}): SeoPage => ({
  path,
  locale,
  title: path,
  description: path,
  titleMain: path,
  ...(path !== '/' && { parent: '/' }),
  ...fields,
})

describe('私有路径与响应头：按规范化后的地址判断', () => {
  const paths = ['/app', '/login', '/en/login', '/zh/login']

  it.each([
    '/login',
    '/login/',
    '/login.html',
    '/login/index',
    '/login/index.html',
    '/zh/login.html',
    '/ZH/login',
    '/EN/login',
    '/Zh/Login/',
    '/%6Cogin',
    '//login',
    '/app/me.html',
  ])('%s 会落到私有路径', (path) => {
    expect(isPrivateRoute(path, paths)).toBe(true)
  })

  it.each(['/', '/index.html', '/login-tips', '/login-tips.html', '/blog/login', '/apple', '/%E0'])(
    '%s 不是私有路径',
    (path) => {
      expect(isPrivateRoute(path, paths)).toBe(false)
    },
  )

  it.each(['front/index.ts', 'server.ts', 'server.node.ts', 'node/http.ts'])(
    '%s 用同一个判断',
    (file) => {
      const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
      expect(source).toMatch(/noindex: isPrivateRoute\(pathname, /)
    },
  )
})

describe('项目登记的私有路径', () => {
  it('robots.txt、页面标签、前置与主程序的响应头、上线检查都认', () => {
    const rules = robots(origin)
      .split('\n')
      .flatMap((line) => {
        const [, kind, path] = /^(Allow|Disallow): (.*)$/.exec(line) ?? []
        return path ? [{ allow: kind === 'Allow', path }] : []
      })
    const front = frontSecurity({}).privatePaths
    const checked = geoPlan({ baseUrl: origin, config: templateConfig, projectFacts: {} })
    for (const path of ['/create', ...(other ? [localizedPath('/create', other)] : [])]) {
      expect(robotsAllows(rules, `${path}/1`), path).toBe(false)
      expect(isPrivateRoute(`${path}.html`, front), path).toBe(true)
      expect(isPrivateRoute(`${path}/1`, privatePaths), path).toBe(true)
      expect(checked.privatePaths, path).toContain(path)
    }
    expect(privateMeta('/create/1')).toEqual([{ name: 'robots', content: 'noindex, nofollow' }])
  })

  it.each(['/create', '/create/new', '/create-guide', '/login', '/login-tips'])(
    '可索引页 %s 与它冲突时构建失败，写明改名或改登记',
    (path) => {
      const pages = [page('/'), page(path)]
      expect(validateSeoPages(pages).errors).toEqual([
        expect.stringMatching(new RegExp(`^${path}: .*改名.*private-paths\\.project\\.ts`)),
      ])
      expect(() => assertSeoPages(pages)).toThrow(path)
    },
  )

  it.runIf(other)('其他语言的页面同样检查', () => {
    const { errors } = validateSeoPages([
      page('/', { locale: other as string }),
      page('/create-guide', { locale: other as string }),
    ])
    expect(errors).toEqual([expect.stringContaining('/create-guide: ')])
  })

  it('改成不可索引后不再冲突，站点地图与 llms.txt 也都不列', () => {
    const pages = [page('/'), page('/create', { indexable: false }), page('/recreate')]
    expect(validateSeoPages(pages).errors).toEqual([])
    for (const text of [sitemap(pages, origin), llmsTxt(pages, origin)]) {
      expect(text).toContain('/recreate')
      expect(text).not.toContain(`${origin}/create`)
    }
  })

  it('站点地图里混进冲突地址时，链接图检查报失败', () => {
    const { failures } = analyzeLinkGraph({
      pages: [],
      targets: new Map(),
      indexable: new Set(['/', '/create-guide', '/recreate']),
      homes: ['/'],
      internalHosts: new Set(['example.com']),
      config: resolveLinkingConfig(undefined),
      privatePaths,
    })
    expect(failures.filter(({ rule }) => rule === 'private-indexable')).toEqual([
      expect.objectContaining({
        page: '/create-guide',
        message: expect.stringContaining('/create'),
      }),
    ])
  })

  it('冲突时指出是哪一条私有路径', () => {
    expect(privatePathConflict('/create-guide', privatePaths)).toBe('/create')
    expect(privatePathConflict('/pricing', privatePaths)).toBeUndefined()
  })
})
