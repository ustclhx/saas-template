import { adminSectionProblems } from '@saas/config/admin-sections'
import { afterEach, describe, expect, it, vi } from 'vitest'
import webPlugins from '../../plugins.gen.ts'
import type { ToolRenderer } from '../ai/tool-renderers.ts'
import { type AppNavItem, registerAppNav, resetAppNav, resolveAppNav } from '../app-shell/nav.ts'
import type {
  AdminMessageKey,
  AdminNavEntry,
  AdminSectionDecl,
  PluginSectionIds,
  WebPluginRegistration,
} from './contract.ts'
import {
  adminSectionInputs,
  pluginAdminNav,
  pluginAdminSections,
  registerPluginAppNav,
  registerPluginToolRenderers,
  runPluginFetch,
} from './extensions.ts'

const Icon = () => null
const owner = { role: 'owner', readOnly: false, isPersonal: true }
const item = (id: string, to: AppNavItem['to'], order?: number): AppNavItem => ({
  id,
  label: () => id,
  icon: Icon,
  to,
  ...(order === undefined ? {} : { order }),
})
const plugin = (id: string, entry: WebPluginRegistration['entry']): WebPluginRegistration => ({
  id,
  entry,
})

afterEach(() => resetAppNav())

describe('应用区导航合并', () => {
  it('插件条目按 order 插入模板条目之间，项目条目可按 id 覆盖插件条目', () => {
    // 与 registry.ts 相同的顺序：模板 → 插件 → 项目
    registerAppNav({
      group: 'tools',
      items: [item('home', '/app/$slug', 0), item('chat', '/app/$slug/chat', 10)],
    })
    registerPluginAppNav(
      [
        plugin('a', {
          appNav: [
            { group: 'tools', items: [item('a-tool', '/app/$slug/usage', 5)] },
            { group: 'settings', items: [item('a-settings', '/app/$slug/settings')] },
          ],
        }),
        plugin('b', {
          appNav: [{ group: 'tools', items: [item('b-tool', '/app/$slug/billing', 5)] }],
        }),
      ],
      registerAppNav,
    )
    registerAppNav({ group: 'content', items: [item('a-tool', '/app/$slug/usage')] })
    expect(
      resolveAppNav(owner).map((group) => [group.id, group.items.map((entry) => entry.id)]),
    ).toEqual([
      ['tools', ['home', 'b-tool', 'chat']],
      ['content', ['a-tool']],
      ['settings', ['a-settings']],
    ])
  })

  it('没有插件时导航不变', () => {
    registerPluginAppNav([], registerAppNav)
    expect(resolveAppNav(owner)).toEqual([])
  })
})

describe('后台菜单', () => {
  it('只返回指定栏目的插件条目，按 order 与插件顺序排列', () => {
    const label = 'admin_models' as const
    const plugins = [
      plugin('a', {
        adminNav: [
          { section: 'models', to: '/admin/models', label, order: 200 },
          { section: 'audit', to: '/admin/audit', label },
        ],
      }),
      plugin('b', { adminNav: [{ section: 'models', to: '/admin/feedback', label }] }),
    ]
    expect(pluginAdminNav(plugins, 'models').map((entry) => entry.to)).toEqual([
      '/admin/feedback',
      '/admin/models',
    ])
    expect(pluginAdminNav(plugins, 'users')).toEqual([])
  })

  it('插件栏目同 id 只取先登记的一个', () => {
    // 栏目 id 由启用插件登记，去掉 studio 等插件的项目里没有可用 id：按测试数据断言类型
    const id = 'review' as AdminSectionDecl['id']
    const plugins = [
      plugin('a', { adminSections: [{ id, label: 'admin_models', order: 40 }] }),
      plugin('b', { adminSections: [{ id, label: 'admin_users', order: 45 }] }),
    ]
    expect(pluginAdminSections(plugins)).toEqual([
      { id: 'review', label: 'admin_models', order: 40 },
    ])
  })
})

describe('后台菜单所属栏目', () => {
  it('启用的插件只挂在核心栏目或已声明的栏目下', () => {
    expect(adminSectionProblems(adminSectionInputs(webPlugins))).toEqual([])
  })

  it('旧分组名报出对应的新栏目，未声明的栏目提示先声明，栏目不能与核心或其他插件同名', () => {
    // 测试数据故意写错栏目，绕过类型检查
    const section = (id: string) => id as AdminNavEntry['section']
    const sectionId = (id: string) => id as AdminSectionDecl['id']
    const plugins: WebPluginRegistration[] = [
      {
        id: 'demo',
        entry: {
          adminNav: [
            { section: section('operations'), to: '/admin/users', label: 'admin_nav_users' },
            { section: section('demo'), to: '/admin/audit', label: 'admin_nav_audit' },
            { section: section('review'), to: '/admin/settings', label: 'admin_nav_settings' },
          ],
          adminSections: [{ id: sectionId('developer'), label: 'admin_nav_audit', order: 85 }],
        },
      },
      {
        id: 'other',
        entry: {
          adminSections: [
            { id: sectionId('review'), label: 'admin_nav_audit', order: 40 },
            { id: sectionId('review'), label: 'admin_nav_audit', order: 45 },
          ],
        },
      },
    ]
    const problems = adminSectionProblems(adminSectionInputs(plugins))
    expect(problems).toHaveLength(4)
    expect(problems[0]).toContain("section: 'developer'")
    expect(problems[1]).toContain('已由插件 other 声明')
    expect(problems[2]).toContain('developer（开发与对接）或 audit')
    expect(problems[3]).toContain('adminSections')
  })

  it('菜单名只收不带参数的后台文案键', () => {
    const plain: AdminMessageKey = 'admin_nav_open'
    // @ts-expect-error 带参数的文案按键取字会缺参数
    const withInputs: AdminMessageKey = 'admin_nav_tabs'
    expect([plain, withInputs]).toHaveLength(2)
  })

  it('菜单只能挂核心栏目或已登记的插件栏目，旧分组名与核心同名的新栏目在类型检查时报错', () => {
    // 用夹具登记表，不依赖当前启用了哪些插件（去掉 studio 的项目里没有 review 栏目）
    type Sections = PluginSectionIds<{ review: true; developer: true; overview: true }>
    const registered: Sections = 'review'
    // @ts-expect-error 核心栏目不用声明
    const core: Sections = 'developer'
    // @ts-expect-error 概况只有一页，不能作为插件栏目
    const overview: Sections = 'overview'
    // @ts-expect-error 0.x 旧分组：改为 developer 或 audit
    const legacy: AdminNavEntry['section'] = 'operations'
    expect([registered, core, overview, legacy]).toHaveLength(4)
  })
})

describe('消息部件渲染器', () => {
  it('按插件顺序登记，后登记的同名渲染器覆盖', () => {
    const first: ToolRenderer = { label: () => 'first' }
    const second: ToolRenderer = { label: () => 'second' }
    const registered = new Map<string, ToolRenderer>()
    registerPluginToolRenderers(
      [
        plugin('a', { toolRenderers: { search: first } }),
        plugin('b', { toolRenderers: { search: second } }),
      ],
      (name, renderer) => registered.set(name, renderer),
    )
    expect(registered.get('search')).toBe(second)
  })
})

describe('fetch 前置处理', () => {
  const request = new Request('https://example.com/agents/x')

  it('第一个返回 Response 的插件结束链路，之后的插件不再调用', async () => {
    const later = vi.fn()
    const handled = new Response('agent')
    const response = await runPluginFetch(
      [
        { id: 'skip', entry: { fetch: async () => undefined } },
        { id: 'none', entry: {} },
        { id: 'bindings-only' },
        { id: 'agents', entry: { fetch: () => handled } },
        { id: 'later', entry: { fetch: later } },
      ],
      request,
    )
    expect(response).toBe(handled)
    expect(later).not.toHaveBeenCalled()
  })

  it('都不处理时返回 undefined，交给核心处理链', async () => {
    expect(await runPluginFetch([{ id: 'skip', entry: { fetch: () => undefined } }], request)).toBe(
      undefined,
    )
  })

  it('前置处理收到入口传入的额外参数（Worker 的 env、ctx）', async () => {
    const fetch = vi.fn((_request: Request, _env: string, _ctx: string) => undefined)
    await runPluginFetch([{ id: 'a', entry: { fetch } }], request, 'env', 'ctx')
    expect(fetch).toHaveBeenCalledWith(request, 'env', 'ctx')
  })
})
