import { describe, expect, it, vi } from 'vitest'

// 根布局 head 的脚本条目在服务端与浏览器端必须逐条一致：路由按内容去重脚本（TanStack Router appendUniqueUserTags），
// 一端多出、少掉或合并掉一条，服务端 HTML 里其后的脚本整体错位，水合报 React #418、正文重新渲染。
// 这里把 createIsomorphicFn 换成可切换两端的实现，分别取两端的 head，再逐条比较。
const state = vi.hoisted(() => ({
  side: 'server' as 'server' | 'client',
  token: null as string | null,
}))

vi.mock('@tanstack/react-start', async (original) => ({
  ...(await original<typeof import('@tanstack/react-start')>()),
  createIsomorphicFn: () => {
    const impl: {
      server?: (...args: unknown[]) => unknown
      client?: (...args: unknown[]) => unknown
    } = {}
    const fn = Object.assign((...args: unknown[]) => impl[state.side]?.(...args), {
      server: (f: (...args: unknown[]) => unknown) => {
        impl.server = f
        return fn
      },
      client: (f: (...args: unknown[]) => unknown) => {
        impl.client = f
        return fn
      },
    })
    return fn
  },
}))
// Cloudflare 统计令牌来自项目配置：默认用项目自己的值，另跑一遍「配了令牌」的情况
vi.mock('../../server/template-config.ts', async (original) => {
  const { templateConfig } = await original<typeof import('../../server/template-config.ts')>()
  const analytics = templateConfig.analytics
  return {
    templateConfig: {
      ...templateConfig,
      analytics: {
        ...analytics,
        get cloudflareToken() {
          return state.token ?? analytics.cloudflareToken
        },
      },
    },
  }
})
vi.mock('../seo/origin.functions.ts', () => ({
  getSeoOrigin: vi.fn(),
}))
vi.mock('../admin/settings-announcement.functions.ts', () => ({ getAnnouncement: vi.fn() }))
vi.mock('../app-shell/impersonation-banner.tsx', () => ({ ImpersonationBanner: () => null }))
vi.mock('../app-shell/announcement-banner.tsx', () => ({
  AnnouncementBanner: () => null,
}))
vi.mock('../i18n/language-controls.tsx', () => ({ LanguageControls: () => null }))

import { baseLocale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'
import { Route } from '../../routes/__root.tsx'

const scriptUrl = 'https://plausible.example/js/script.manual.js'
// 根路由加载数据的几种统计配置（单站 / 多站 Plausible、pvuv），两端拿到的是同一份
const loaderVariants: Record<string, Record<string, unknown> | undefined> = {
  无加载数据: undefined,
  未配置统计: { plausible: null },
  Plausible单站: { plausible: { domain: 'acme', scriptUrl } },
  Plausible多站: {
    plausible: { domain: '', scriptUrl, sites: { 'a.example': 'a', 'b.example': 'b' } },
  },
  'Plausible多站+pvuv': {
    plausible: { domain: '', scriptUrl, sites: { 'a.example': 'a' } },
    pvuv: { fallback: '', sites: { 'a.example': 'p1' } },
  },
}
const pathnames = [
  '/',
  '/pricing',
  '/zh',
  '/s/sample/T',
  '/zh/s/sample/T',
  '/app/personal/chat',
  '/admin/users',
]

// 确认各种统计脚本确实被覆盖到，而不是 head 恰好为空
const seen = new Set<string>()

type Head = NonNullable<typeof Route.options.head>
async function headScripts(
  side: 'server' | 'client',
  pathname: string,
  loaderData: Record<string, unknown> | undefined,
  // 站内跳转时传同一个对象：浏览器端把「到过带令牌的地址」记在 window 上
  page: Record<string, unknown> = {},
) {
  const head = Route.options.head as Head
  state.side = side
  // 浏览器端按地址栏路径判断 pvuv（page-path.isomorphic.ts）：地址栏就是这个页面
  if (side === 'client') {
    const location = new URL(pathname, 'https://acme.example')
    vi.stubGlobal('window', Object.assign(page, { location }))
  }
  try {
    const result = await head({
      matches: [{ pathname: pathname.split('?')[0] }],
      loaderData,
    } as unknown as Parameters<Head>[0])
    return (result?.scripts ?? []).map((script) => JSON.stringify(script ?? null))
  } finally {
    state.side = 'server'
    vi.unstubAllGlobals()
  }
}

/** 列出一种情形下的全部问题，每条写清是哪条脚本、怎么改 */
async function problems(label: string, pathname: string, loaderData?: Record<string, unknown>) {
  const found: string[] = []
  const sides = {
    server: await headScripts('server', pathname, loaderData),
    client: await headScripts('client', pathname, loaderData),
  }
  for (const script of sides.server) seen.add(script)
  for (const [side, scripts] of Object.entries(sides)) {
    const where = `[${label} ${pathname} ${side === 'server' ? '服务端' : '浏览器端'}]`
    scripts.forEach((script, index) => {
      if (/"children":""/.test(script) || script === 'null')
        found.push(
          `${where} 第 ${index + 1} 条脚本内容为空：${script}。没有内容时不要输出这一条（返回空数组再展开），不要输出空脚本。`,
        )
      if (scripts.indexOf(script) !== index)
        found.push(
          `${where} 第 ${index + 1} 条脚本与第 ${scripts.indexOf(script) + 1} 条内容相同：${script.slice(0, 120)}。路由会把它们合并成一条，删掉重复的那条。`,
        )
    })
  }
  const length = Math.max(sides.server.length, sides.client.length)
  for (let index = 0; index < length; index++)
    if (sides.server[index] !== sides.client[index])
      found.push(
        `[${label} ${pathname}] 第 ${index + 1} 条脚本两端不一致：服务端 ${String(sides.server[index]).slice(0, 120)}，浏览器端 ${String(sides.client[index]).slice(0, 120)}。` +
          '根布局 head 的脚本两端必须逐条相同：不要用 createIsomorphicFn 让浏览器端返回空串或别的内容；只想由服务端输出的脚本不要放进 head 的 scripts 列表。',
      )
  return found
}

it('文档到过带令牌的地址后，站内跳到公开页、再回来，浏览器端都不补 Cloudflare 脚本；整页加载后照常输出', async () => {
  /** 同一份文档里依次站内打开这些地址，各有几个 Cloudflare 脚本 */
  const visit = async (page: Record<string, unknown>, ...paths: string[]) => {
    const counts: number[] = []
    for (const path of paths)
      counts.push(
        (await headScripts('client', path, { plausible: null }, page)).filter((script) =>
          script.includes('cloudflareinsights'),
        ).length,
      )
    return counts
  }
  state.token = 'guard-token'
  overwriteGetLocale(() => baseLocale)
  try {
    expect(await visit({}, '/s/sample/T', '/', '/pricing', '/s/sample/T')).toEqual([0, 0, 0, 0])
    expect(await visit({}, '/reset-password?token=T', '/')).toEqual([0, 0])
    expect(await visit({}, '/', '/login?redirect=%2Fapp', '/pricing')).toEqual([1, 1, 1])
    // 预渲染页带着 ?token= 打开：HTML 里已有脚本与守门代码，浏览器端列表保持一致，脚本由守门代码停住
    expect(await visit({ __cfBeacon: undefined }, '/?token=T')).toEqual([1])
  } finally {
    state.token = null
  }
})

describe('根布局 head 脚本两端一致（防水合错位 #418）', () => {
  it('各语言、各统计配置下没有空脚本、没有重复条目，服务端与浏览器端逐条相同', async () => {
    const found: string[] = []
    try {
      for (const token of [null, 'guard-token'])
        for (const locale of locales)
          for (const [name, loaderData] of Object.entries(loaderVariants))
            for (const pathname of pathnames) {
              state.token = token
              overwriteGetLocale(() => locale)
              found.push(
                ...(await problems(
                  `${locale} ${name}${token ? ' Cloudflare统计' : ''}`,
                  pathname,
                  loaderData,
                )),
              )
            }
    } finally {
      state.token = null
      overwriteGetLocale(() => baseLocale)
    }
    expect(found).toEqual([])
    const all = [...seen].join('\n')
    for (const marker of ['data-domain', 'application/json', 'cloudflareinsights', 'children'])
      expect(all, `没有覆盖到含 ${marker} 的脚本`).toContain(marker)
  })
})
