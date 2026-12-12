// web 侧插件扩展点（openspec add-plugin-system 决策 5）。插件入口模块的 default 导出符合下面的接口，
// 由 scripts/plugins/generate.mjs 生成的 plugins*.gen.ts 汇总；核心只从生成文件读取，不直接导入插件。
// 只开放这些扩展点，不够用时再按需新增并记录在 docs/plugins.md。Cloudflare Worker 入口的约定见
// server/cloudflare/plugins.ts（含 Cloudflare 类型，不进入目标中立的类型检查），Node 入口的约定见
// node/plugins.ts（只供 Node 目标引用，本文件不依赖 Node 配置类型）。
import type { AgentToolContext, AgentToolContribution } from '@saas/ai'
import type { Database } from '@saas/db'
import type { RateLimiter } from '@saas/platform'
import type { m as adminMessages } from '../../paraglide-admin/messages.js'
import type { FileRoutesByTo } from '../../routeTree.gen.ts'
import type { WebAiRuntime } from '../../server/runtime.ts'
import type { ToolRenderer } from '../ai/tool-renderers.ts'
import type { AppNavGroupId, AppNavItem } from '../app-shell/nav.ts'

type AdminMessages = typeof adminMessages

/**
 * 后台文案键（paraglide-admin 的文案函数名），只收不带参数的文案：菜单名、栏目名与待处理名称都按键直接取字。
 * 只导入类型：插件 web 入口会进公开页的脚本，不能带上后台文案。
 */
export type AdminMessageKey = {
  [K in keyof AdminMessages]: AdminMessages[K] extends (inputs?: Record<string, never>) => string
    ? K
    : never
}[keyof AdminMessages]

/** 核心后台栏目（概况只有一页，不接插件菜单）；完整清单与核对规则见 @saas/config/admin-sections */
export type AdminSectionId = 'users' | 'orders' | 'models' | 'settings' | 'audit' | 'developer'

/**
 * 插件新建的后台栏目登记表。声明 adminSections 的插件在 web.ts 里增补键，菜单才能写这个栏目：
 * `declare module '@web/features/plugins/contract.ts' { interface AdminPluginSections { review: true } }`
 * 与核心栏目同名的键不生效（类型上被排除，scripts/check-plugins.mjs 报错）。
 */
// biome-ignore lint/suspicious/noEmptyInterface: 由插件的 declare module 增补键
export interface AdminPluginSections {}
export type AdminPluginSectionId = PluginSectionIds<AdminPluginSections>
/** 登记表 → 可用的插件栏目 id：排除与核心栏目、概况同名的键（单测用夹具登记表验证，不依赖启用了哪些插件） */
export type PluginSectionIds<Sections> = Exclude<
  Extract<keyof Sections, string>,
  AdminSectionId | 'overview'
>

/**
 * 后台菜单条目：显示为所在栏目的页内标签，按 order 排序（默认 100）。
 * 0.x 的 `group`（people / billing / ai / operations）已删除，`section` 只收核心栏目与已登记的插件栏目，
 * 写旧分组名时类型检查报错，scripts/check-plugins.mjs 报出对应新栏目：
 * people → users、billing → orders、ai → models、operations → developer 或 audit（docs/plugins.md）。
 */
export interface AdminNavEntry {
  section: AdminSectionId | AdminPluginSectionId
  to: Extract<keyof FileRoutesByTo, `/admin/${string}`>
  /** 列表页从第一页开始时传 `{ offset: 0 }` */
  search?: Record<string, unknown>
  /** 不在 to 之下、但属于这个标签的页面路径前缀（如详情页），打开时栏目与标签照样高亮 */
  matches?: readonly `/admin/${string}`[]
  /** 后台文案键：由服务端按后台语言取文字，插件 web 入口不导入后台文案 */
  label: AdminMessageKey
  order?: number
  /** 标签与栏目上的待处理数量（如待确认操作）；后台布局加载时读取，失败或为 0 时不显示 */
  count?: () => Promise<number>
  /** 旧分组字段，已删除：类型检查在这里报错，提示改用 section */
  group?: never
}

/** 插件新增的后台栏目；栏目里的标签由 adminNav 中 section 等于该 id 的条目组成，没有条目时栏目不显示 */
export interface AdminSectionDecl {
  /** 先在 AdminPluginSections 登记；不能与核心栏目或其他插件的栏目同名 */
  id: AdminPluginSectionId
  /** 后台文案键 */
  label: AdminMessageKey
  /** 侧栏位置：概况 10、用户 20、订单与退款 30、模型 50、设置 60、操作记录 70、开发者 80 */
  order: number
}

/** 后台概况「待处理」项的归属范围：全署共用（默认）或按站点拆分 */
export type AdminPendingScope = 'site' | 'deployment'

/**
 * 后台概况「待处理」一项（admin-charts-console 决策 6）：打开概况或调用 MCP `ops.pending` 时现取数量。
 * `count` 只在服务端调用，实现须用 createServerOnlyFn 包裹并按需 import()，不进客户端包。
 */
interface AdminPendingDeclBase {
  /** 稳定标识，总控台按它跨站相加 */
  id: string
  /** 后台文案键：概况页与 MCP 在服务端按后台语言取文字 */
  label: AdminMessageKey
  /** 在「待处理」一排的位置：退款待审 10、投诉待处理 20、作品待审核 30、待本人确认 40 */
  order: number
  to: AdminNavEntry['to']
  search?: Record<string, unknown>
  /** 功能在当前配置下不可用时返回 false，该项不出现 */
  visible?: () => boolean
}

export type AdminPendingDecl =
  | (AdminPendingDeclBase & {
      /**
       * 按站点拆分的待处理项：必须同时提供 `count` 与 `countUnassigned`，
       * 确保多站批量概况中「各已配置站点 + 未归属 = 全量」。
       */
      scope: 'site'
      count: (db: Database, site?: string) => Promise<number>
      /** 多站模式下统计未归属（site 为空或不在已知配置站点中）的待处理数量 */
      countUnassigned: (db: Database, knownSites: readonly string[]) => Promise<number>
    })
  | (AdminPendingDeclBase & {
      /**
       * 缺省为 `'deployment'`（全署共用，防止未适配多站的旧插件在多站批量返回中被重复计数）。
       */
      scope?: 'deployment'
      count: (db: Database) => Promise<number>
      countUnassigned?: never
    })

/** web 入口（两目标共用，含客户端）：导航、对话消息部件渲染器与附加站点地图 */
export interface WebPluginModule {
  /** 应用区侧边栏条目；顶部布局（ui.appLayout: 'topbar'）也会渲染这些条目 */
  appNav?: readonly { group: AppNavGroupId; items: readonly AppNavItem[] }[]
  adminNav?: readonly AdminNavEntry[]
  adminSections?: readonly AdminSectionDecl[]
  adminPending?: readonly AdminPendingDecl[]
  /** 对话中工具调用卡片的显示名与详情，键为工具名；项目在 message-parts.project.tsx 中可覆盖 */
  toolRenderers?: Readonly<Record<string, ToolRenderer>>
  /** 站点根路径下的附加站点地图，由 robots.txt 列出 */
  sitemaps?: readonly string[]
}

/** fetch 前置处理：在 Start 处理之前依次调用，返回 Response 即结束；返回 undefined 交给下一个 */
export type PluginFetch<Args extends unknown[]> = (
  request: Request,
  ...args: Args
) => Response | undefined | Promise<Response | undefined>

export interface WebPluginRegistration {
  readonly id: string
  readonly entry: WebPluginModule
}

/**
 * agent 工具在对话实例（Durable Object）中执行时可用的服务。实例不在 web 的请求运行时中，
 * 这些依赖由 agents 插件按 Worker 绑定装配；工具只读取自己需要的密钥与绑定。
 * 与 plugins/agents/src/tool-context.ts 同形（agents 插件不经 @web 引用本类型，便于独立类型检查）。
 */
export interface AgentToolServices {
  /** Worker 的绑定与变量（只读） */
  readonly env: Readonly<Record<string, unknown>>
  /** 插件 Worker 入口提供的 AI 任务工作流，与 web 运行时的 `ai.workflow` 同源 */
  readonly aiWorkflow: WebAiRuntime['workflow']
  readonly rateLimiter: RateLimiter
}

/** 插件工具的执行上下文；`services` 只在对话实例中提供，测试等场景可能缺省 */
export type PluginAgentToolContext = AgentToolContext<Database, AgentToolServices | undefined>

/** web 入口可具名导出 agentTools，只有启用 agents 的 Worker 会读取它。 */
export interface WebAgentToolRegistration {
  readonly id: string
  readonly entry: {
    readonly default: WebPluginModule
    readonly agentTools?: AgentToolContribution<PluginAgentToolContext>
  }
}
