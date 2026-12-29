import { z } from 'zod'
import { normalizeSiteHost } from './analytics.ts'
import type { MediaPluginConfig } from './media.ts'
import type { PluginConfigSection } from './plugins.ts'

/**
 * 模板配置（`template.config.ts`）：功能开关与产品形态，改代码、重新部署才生效。
 * 除 `app` 外每一项都有默认值（取自 docs/02-project-structure.md §3 草案），
 * 非法取值（未知的登录方式、计费方式等）在类型检查阶段报错。
 */

export type OAuthProvider = 'google' | 'github'
export type PaymentProvider = 'stripe' | 'paypal'
/** 'per_call' 按次 | 'token' 按 token | 'per_unit' 按张/秒 */
export type PricingMode = 'per_call' | 'token' | 'per_unit'
export type AiModality = 'text' | 'image' | 'video'

export type DefaultLocale = 'en' | 'zh'

/**
 * 同部署多站声明：单个部署按 Host 服务 2 个及以上业务站点时在 `template.config.ts` 顶层声明 `sites`；
 * 单站部署留空 `{}`（默认），零行为变化。
 */
export interface SiteDeclaration {
  /** 该站点的生产裸主机名列表（不含协议、端口或路径），`hosts[0]` 为规范主域名 */
  readonly hosts: readonly string[]
  /** 站点默认展示名 */
  readonly name: string
  /** 按语言覆盖的展示名（如 `{ en: 'Site A', zh: '站点甲' }`） */
  readonly names?: Readonly<Record<string, string>>
}

/** 未归属历史数据（`site` 为空或不在已配置站点中）的保留站点键 */
export const UNASSIGNED_SITE = '__unassigned__'

/** 同部署最多声明的业务站点数上限（约束每日汇总与批量概况的分组规模与响应体积） */
export const MAX_CONFIGURED_SITES = 20

const SITE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const SITE_HOST_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/
const RESERVED_SITE_IDS = new Set(['all', 'default', UNASSIGNED_SITE])

/**
 * 营销区块的多语言文案：单语言项目可直接写字符串；多语言时按 `i18n.locales` 逐个填写，
 * 缺少某个语言会在类型检查阶段报错（openspec add-ui-design-system tasks 8.5）。
 */
export type LocalizedText<L extends string = string> = string | Readonly<Record<L, string>>

/** 数据背书的一项：数值原样展示（如 `12,000+` / `1.2 万+`），模板不提供任何默认数值 */
export interface MarketingStat<L extends string = string> {
  readonly value: LocalizedText<L>
  readonly label: LocalizedText<L>
}

/** 「三步流程」的一步；序号按数组顺序生成 */
export interface MarketingStep<L extends string = string> {
  readonly title: LocalizedText<L>
  readonly description: LocalizedText<L>
}

/** 编号产品矩阵的一项；编号按数组顺序生成（01、02…） */
export interface MarketingProduct<L extends string = string> {
  readonly title: LocalizedText<L>
  readonly description: LocalizedText<L>
  /** 16:10 产品截图；省略时显示占位框 */
  readonly image?: { readonly src: string; readonly alt: LocalizedText<L> }
  /** 主按钮 */
  readonly primary: { readonly label: LocalizedText<L>; readonly href: string }
  /** 次级链接的地址 */
  readonly secondaryHref: string
  /**
   * 次级链接的文字：写目标页的主词或具体说明（如「功能概览」），不要写「了解更多」等禁用锚文本
   * （docs/seo-internal-linking.md）；省略时用产品标题
   */
  readonly secondaryLabel?: LocalizedText<L>
}

/**
 * 预渲染营销页的首屏关键路径（apps/web 构建后处理，只改写预渲染 HTML）：
 * - hydration：eager 照常输出 modulepreload 与水合入口；after-paint 去掉 modulepreload，首次内容绘制后再加载入口
 * - criticalCss：full 内联整份样式表；used 只内联该页用到的规则，完整样式表在首次内容绘制后加载
 * - homeScriptGzipBudget：首页客户端静态闭包 gzip 合计上限（字节），null 不检查
 */
export interface MarketingPerformance {
  readonly hydration: 'eager' | 'after-paint'
  readonly criticalCss: 'full' | 'used'
  readonly homeScriptGzipBudget: number | null
}

/** 内链检查模式：report 只输出报告；enforce 在失败级问题存在时构建失败 */
export type SeoLinkingMode = 'report' | 'enforce'

/** 有序系列的排序字段：declared 按页面清单中的声明顺序，date 按发布时间，titleMain 按主词 */
export type SeoSeriesOrder = 'declared' | 'date' | 'titleMain'

/** 模板内置的禁用锚文本；项目配置的 `bannedAnchors` 在此基础上增补 */
export const defaultBannedAnchors = [
  '点击这里',
  '了解更多',
  '查看详情',
  'here',
  'click here',
  'read more',
  'learn more',
] as const

/**
 * 站内链接规范（openspec seo-internal-linking design 决策 5）。页面层级声明在 SeoPage，
 * 这里只放阈值与项目级清单；构建后的链接图检查与模板区块读取同一份配置。
 */
export interface SeoLinkingConfig {
  /** 未配置时为 report，衍生项目同步后构建不立即失败；模板仓库自身为 enforce */
  readonly mode: SeoLinkingMode
  /** 警告级规则的阈值 */
  readonly thresholds: {
    /** 页头频道链接数下限 */
    readonly headerLinksMin: number
    /** 页头频道链接数上限 */
    readonly headerLinksMax: number
    /** 声明了 group 的详情页正文链接下限 */
    readonly groupBodyLinksMin: number
    /** 从首页出发的最短点击深度上限 */
    readonly maxDepth: number
    /** 钱页站内入链下限 */
    readonly moneyInlinksMin: number
    /** 页脚链接数上限 */
    readonly footerLinksMax: number
  }
  /**
   * 项目增补的禁用锚文本（去掉首尾空白、忽略大小写去重）；检查时与 `defaultBannedAnchors` 合并，
   * 内置词不能移除。
   */
  readonly bannedAnchors: readonly string[]
  /** 钱页地址（不带语言前缀的 path）；也可在 SeoPage 上声明 `priority: 'money'` */
  readonly moneyPages: readonly string[]
  /** 姊妹站域名（只写主机名，如 west.example.com）；指向它们的链接须 nofollow 且不在导航层 */
  readonly sisterDomains: readonly string[]
  /** 有序系列：`group` 为分组地址（与 SeoPage.group 相同），同组页面按 `orderBy` 排出上一篇／下一篇 */
  readonly series: readonly { readonly group: string; readonly orderBy: SeoSeriesOrder }[]
  /** hub 列表单页最多列出的下级数，超出时分页 */
  readonly hubPageSize: number
  /** 详情页「同组」区块最多列出的同组页面数（建议 3–5），同组页面更少时全部列出 */
  readonly groupLinksMax: number
  /**
   * 多站点项目（同一部署按 Host 服务多个站点、各站点使用不同 origin）按站点分组的语言；为空（默认）时全部语言属于
   * 同一站点。未列入任何分组的语言同属一个隐含站点。
   * - 回退页：原语言与页面语言属于同一站点时 canonical 才指向原语言，否则按普通页面处理，避免跨站 canonical；
   * - 构建后链接图检查：声明了 `previewHost` 的站点各自成图，以该主机名作 Host 请求 preview，不做 DNS 解析。
   */
  readonly sites: readonly SeoLinkingSite[]
  /**
   * 链接图多语言检查中额外视为「语言 Cookie」的名称（公开页响应不得 `Set-Cookie`，ML-03／ML-05）。
   * Paraglide 的 Cookie 名与旧版偏好 Cookie 名已内置，名称含 lang／locale 的 Cookie 也会被识别；只在项目用了
   * 其他名称时填写。
   */
  readonly languageCookies: readonly string[]
  /**
   * hreflang x-default 的语言偏好（有序）：x-default 指向本页存在的第一个列出语言的版本，都不存在时按默认规则
   * （站点或全局默认语言，再按 `i18n.locales` 顺序）。为空（默认）时模板输出用默认规则，链接图检查只校验
   * x-default 恰好一条。站点可用 `sites[].xDefaultLocales` 覆盖。
   */
  readonly xDefaultLocales: readonly string[]
  /**
   * 链接图检查 `language-prompt-ssr` 额外识别的语言提示标记（HTML 属性名，小写；以 `*` 结尾表示前缀匹配，
   * 如 `data-locale-prompt*`）。内置 `data-language-prompt` 与 `data-locale-suggestion*`，只在项目有自己的提示组件时填写。
   */
  readonly promptMarkers: readonly string[]
}

export interface SeoLinkingSite {
  /** 该站点服务的语言（`i18n.locales` 中的语言 id），一种语言只能属于一个站点 */
  readonly locales: readonly string[]
  /**
   * 链接图检查在 preview 中访问该站点使用的主机名（不含协议与端口，如 `localhost`、`docs.localhost`），
   * 端口取 preview 地址；省略时该站点不单独检查
   */
  readonly previewHost?: string | undefined
  /**
   * 该站点的生产主机名（只写主机名，如 `example.com`、`www.example.com`，不含协议与端口），各站点之间不能重复。
   * 请求时按 Host（忽略端口）匹配 `hosts` 或 `previewHost` 选出站点，按站点做默认语言前缀的 301；
   * 没有匹配（如 staging、未登记的域名）时按全局 `i18n` 处理。
   */
  readonly hosts?: readonly string[] | undefined
  /**
   * 该站点以无前缀地址服务的语言（站点内的默认语言），必须是本站点的语言；`null` 表示该站点所有语言都带前缀。
   * 省略时：站点包含 `i18n.defaultLocale` 则为它，否则为 `null`。用于默认语言前缀的 301、链接图检查的
   * `default-locale-prefix` 与 x-default 的默认规则；请求按 Host 匹配 `hosts`／`previewHost` 选出站点（docs/multilingual-seo.md「多站点」）。
   */
  readonly defaultLocale?: string | null | undefined
  /** 该站点页面的 x-default 语言偏好，覆盖 `seo.linking.xDefaultLocales` */
  readonly xDefaultLocales?: readonly string[] | undefined
}

export interface SeoLinkingInput {
  mode?: SeoLinkingMode
  thresholds?: Partial<SeoLinkingConfig['thresholds']>
  /** 增补的禁用锚文本，与模板内置词合并，不能移除内置词 */
  bannedAnchors?: readonly string[]
  moneyPages?: readonly string[]
  sisterDomains?: readonly string[]
  series?: readonly { group: string; orderBy?: SeoSeriesOrder }[]
  hubPageSize?: number
  groupLinksMax?: number
  sites?: readonly SeoLinkingSite[]
  languageCookies?: readonly string[]
  xDefaultLocales?: readonly string[]
  promptMarkers?: readonly string[]
}

/** 主题预设名单（packages/ui/src/styles/presets/*.css）；@saas/web 的测试断言它与 @saas/ui 的 UI_PRESETS 一致 */
/** `billing.appId` 的格式；支付通知里的 `app` 标记也按它判断是否合法 */
export const BILLING_APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,15}$/

export const uiPresets = ['neutral', 'blue', 'violet', 'green'] as const
export const uiShapes = ['sharp', 'rounded', 'pill'] as const
export const uiDensities = ['default', 'compact'] as const
/** App 区布局：sidebar 工作台侧边栏（模板默认）| topbar 原有顶部布局 */
export const uiAppLayouts = ['sidebar', 'topbar'] as const

/** `ui` 段在运行时校验：template.config.ts 写了未知预设时构建期即报错，而不是静默回退 */
export const uiConfigSchema = z.strictObject({
  preset: z.enum(uiPresets).default('neutral'),
  shape: z.enum(uiShapes).default('rounded'),
  /** 控件尺寸阶梯：default 36px，compact 28px */
  density: z.enum(uiDensities).default('default'),
  /** App 区布局：sidebar 工作台侧边栏 | topbar 原有顶部布局（已有衍生项目可设为 topbar 保持原样） */
  appLayout: z.enum(uiAppLayouts).default('sidebar'),
})

export type UiPreset = (typeof uiPresets)[number]
/** 组件圆角形状 */
export type UiShape = (typeof uiShapes)[number]
/** 控件尺寸阶梯：default 36px，compact 28px */
export type UiDensity = (typeof uiDensities)[number]
/** App 区布局 */
export type UiAppLayout = (typeof uiAppLayouts)[number]

export const textConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  thinking: z
    .strictObject({
      default: z.enum(['off', 'on']).default('off'),
      userToggle: z.boolean().default(false),
    })
    .prefault({}),
  reasoning: z.strictObject({ display: z.boolean().default(false) }).prefault({}),
  failedReplyRefund: z.enum(['no-visible-output', 'all']).default('no-visible-output'),
  /**
   * 每轮回复后生成的后续推荐问题（add-subject-chat design 决策 5）：默认关闭，每条回复最多生成一次。
   * charge 为 false 时由平台承担；为 true 时先预扣、按实际 token 用量扣积分，且只对按 token 计价的
   * 模型生成（按次计价的模型会让每次追问收一次完整单轮费用，直接跳过）。
   * modelKey 为空时用回复所用的模型；建议配置一个便宜的、按 token 计价的模型 key。
   */
  followUps: z
    .strictObject({
      enabled: z.boolean().default(false),
      charge: z.boolean().default(false),
      count: z.number().int().min(2).max(3).default(3),
      modelKey: z.string().min(1).max(200).nullable().default(null),
    })
    .prefault({}),
})

export type TextConfig = z.infer<typeof textConfigSchema>

/** 缺少译文时的处理方式：`hide` 不发布（404），`fallback` 以默认语言内容回退显示。 */
export type UntranslatedMode = 'hide' | 'fallback'

/** 解析后的完整配置：所有选项都有值。 */
export interface TemplateConfig<L extends string = string> {
  readonly app: {
    readonly name: string
    readonly url: string
    readonly supportEmail: string
    /**
     * 本站官方主页的完整网址（社媒、GitHub、应用商店等），写进 Organization 结构化数据的 `sameAs`，
     * 帮搜索引擎和 AI 确认这些账号属于同一个品牌。只填自己的、打得开的 https 地址；空数组不输出该字段。
     */
    readonly sameAs: readonly string[]
  }
  /** 同部署多站注册表（键为站点 ID）；单站为空对象 `{}`，多站至少声明 2 个站点 */
  readonly sites: Readonly<Record<string, SiteDeclaration>>
  readonly i18n: {
    readonly enabled: boolean
    readonly locales: readonly L[]
    readonly defaultLocale: L
    /**
     * 缺少译文的公开内容如何处理（ML-04）：`'hide'`（默认）不发布，该语言地址返回 404，
     * 不进站点地图、hreflang 与站内链接；`'fallback'` 以默认语言内容显示，canonical 指向原语言页
     */
    readonly untranslated: UntranslatedMode
    /** 已登录且主动切换过语言的用户打开默认语言首页时，带到所选语言首页（ML-09），默认关闭 */
    readonly rememberHomeLocale: boolean
  }
  readonly tenancy: {
    /** false = 仅个人空间；true = 允许团队 workspace */
    readonly multiTenant: boolean
    readonly maxWorkspacesPerUser: number
  }
  readonly auth: {
    readonly emailPassword: boolean
    /**
     * 邮箱密码注册是否必须先验证邮箱才能登录。默认否：注册不发验证邮件，
     * 由用户在账号设置或领取注册赠送积分时主动发起验证（docs/04-auth-and-tenancy.md §1）
     */
    readonly requireEmailVerification: boolean
    /** 邮箱验证码登录（emailOTP 插件） */
    readonly emailOtp: boolean
    /** 魔法链接登录（magicLink 插件） */
    readonly magicLink: boolean
    readonly oauth: readonly OAuthProvider[]
    readonly twoFactor: boolean
    readonly turnstile: boolean
    /**
     * 登录保持天数：同一浏览器在此期间内访问过就自动续期（每天最多续一次），超过此天数未访问才需重新登录。
     * 登录页同期记住上次使用的登录方式。管理员敏感操作仍按 admin.stepUpMinutes 要求重新验证
     */
    readonly sessionDays: number
  }
  readonly billing: {
    readonly enabled: boolean
    /**
     * 项目标识：写入 Stripe 结账元数据；收到明确标着别的项目、且本站没有对应记录的 Stripe 通知时直接忽略。
     * 同一 Stripe 账户下各项目不同，上线后保持固定。
     */
    readonly appId: string | null
    /**
     * 订阅付款在买家卡账单上的站名（Stripe）：价格同步之后新建的订阅商品描述设为「账户缩短前缀 后缀」，
     * 已有商品不改；一次性付款（积分包）与 PayPal 不带。null 不加（独立 Stripe 账户的站点用账户自己的名称即可）。
     * 2–10 个大写拉丁字母、数字或空格，至少一个字母，首尾不能是空格
     */
    readonly statementSuffix: string | null
    /** 结账页展示顺序 */
    readonly providers: readonly PaymentProvider[]
    /** ISO 4217 小写货币代码 */
    readonly currency: Lowercase<string>
    /** 邮箱验证后发放 */
    readonly signupBonusCredits: number
    /** past_due 期间保留权益的天数 */
    readonly pastDueGraceDays: number
    /** 订阅积分批次在周期末之后的额外有效期 */
    readonly subscriptionCreditGraceHours: number
    /** 实际消耗超出预扣时平台承担的上限，超出部分从余额补扣 / 记欠费 */
    readonly overage: {
      /** 单次最多承担预扣额的比例 */
      readonly maxRatio: number
      /** 单次最多承担的积分 */
      readonly maxCredits: number
      /** 每个空间每天最多承担的积分 */
      readonly dailyBudgetPerWorkspace: number
    }
    /** 可申请退款的付款时间范围；退款需人工审核，默认不主动退 */
    readonly refundWindowDays: number
  }
  /** 后台（openspec add-admin-step-up） */
  readonly admin: {
    /**
     * 敏感后台操作重新验证的有效期（分钟，1–60，默认 10）：自验证起计算、不随使用延长。
     * 只做模板配置、不做运行时设置，避免被盗会话把它调大。
     */
    readonly stepUpMinutes: number
    /**
     * 后台时间显示用的时区（IANA 名称，默认 Asia/Shanghai）：列表、详情与导出表格的时间都按它显示，
     * 概况页脚的「数据到 …」也按它换算；每日汇总仍按 UTC 日切分（admin-charts-console 决策 9）。
     */
    readonly timeZone: string
    /**
     * 测试邮箱域名（openspec exclude-test-accounts-from-metrics）：以这些域名或其子域的邮箱注册的账号
     * 自动标为测试账号，不计入后台统计。内置示例域名（example.com/net/org、.test、.example）不必列出。
     * 只影响之后的注册；已有账号经后台用户页或 MCP `users.set_test_account` 补标。
     */
    readonly testEmailDomains: readonly string[]
  }
  readonly credits: {
    readonly enabled: boolean
    /** 真实登录用户访问 App 时领取每日积分，默认关闭。 */
    readonly dailyEnabled: boolean
  }
  readonly shareCards: {
    /** 分享默认有效天数；null 表示永不过期。 */
    readonly defaultTtlDays: number | null
  }
  readonly marketing: {
    readonly enabled: boolean
    /**
     * 还没开收费时，在定价页公开只读的预告价格表；内容写在
     * apps/web/src/features/marketing/pricing-preview.project.ts。与 `billing.enabled` 二选一
     */
    readonly pricingPreview: boolean
    /**
     * 数据背书区块（用户数、评分等）：数值与来源由项目填写，`items` 为空时整个区块不渲染。
     * 最多 4 项；`source` 为数据来源说明（如统计口径与日期），显示在数值下方。
     */
    readonly stats: {
      readonly items: readonly MarketingStat<L>[]
      readonly source: LocalizedText<L> | null
    }
    /** 首页「如何开始」流程（通常 3 步），为空时区块不渲染 */
    readonly steps: readonly MarketingStep<L>[]
    /** 首页编号产品矩阵，为空时区块不渲染 */
    readonly products: readonly MarketingProduct<L>[]
    /** 营销页右下角的悬浮 AI 入口：链接到 href（默认 /app，登录后进入空间），不内嵌对话 */
    readonly aiEntry: { readonly enabled: boolean; readonly href: string }
    /** 预渲染营销页的首屏关键路径（openspec add-marketing-critical-path）；默认与改动前一致 */
    readonly performance: MarketingPerformance
  }
  readonly seo: {
    /** 站内链接规范与构建后链接图检查（docs/seo-internal-linking.md） */
    readonly linking: SeoLinkingConfig
  }
  /** 界面主题（openspec add-ui-design-system design D2/D3）；项目品牌色放 apps/web/src/styles/brand.css */
  readonly ui: {
    /** 主题预设：强调色、圆角与焦点环；根布局在服务端写到 <html data-preset> */
    readonly preset: UiPreset
    readonly shape: UiShape
    readonly density: UiDensity
    /** App 区布局：sidebar 工作台侧边栏（默认）| topbar 原有顶部布局 */
    readonly appLayout: UiAppLayout
  }
  readonly ai: {
    readonly text: TextConfig
    readonly image: boolean
    readonly video: boolean
    /** 新建模型时的默认计费方式，后台可逐个模型修改 */
    readonly defaultPricingMode: { readonly [M in AiModality]: PricingMode }
  }
  /**
   * 启用的构建期插件：键为插件 id，值为该插件的配置段（openspec add-plugin-system）。
   * 未出现的插件不进入路由树、服务端与 jobs 入口；配置段由插件清单的 schema 在生成注册文件时校验。
   */
  readonly plugins: Readonly<Record<string, PluginConfigSection>> & {
    readonly media?: MediaPluginConfig
  }
  readonly features: {
    /**
     * 产品漏斗的唯一真相源，单选避免多套并行（docs/analytics.md）。
     * plausible：无 Cookie 统计，配置 PLAUSIBLE_DOMAIN / PLAUSIBLE_HOST 后才注入，长期词站可设 false；
     * posthog：用户同意且未设置 DNT 时加载。
     */
    readonly analytics: 'plausible' | 'posthog' | false
    /** API Key 调用 /api/v1 */
    readonly publicApi: boolean
    readonly blog: boolean
    readonly docs: boolean
    readonly waitlist: boolean
    readonly newsletter: boolean
    /** 答案优先指南页（/guides），关闭时路由 404、内容不进入构建产物 */
    readonly guides: boolean
  }
  /** 这些值会发送到浏览器，只能填写公开的站点 token / 项目 key。 */
  readonly analytics: {
    readonly cloudflareToken: string
    readonly posthogKey: string
    readonly posthogHost: string
    /**
     * 只用于 selfhost 构建期预渲染（该目标的 HTML 在镜像内生成，读不到运行时环境）；
     * Cloudflare 与所有动态页面都以环境变量 PLAUSIBLE_DOMAIN / PLAUSIBLE_HOST 为准。
     */
    readonly plausibleDomain: string
    readonly plausibleHost: string
    /**
     * 同上，只用于 selfhost 预渲染：访问域名到 site 的映射 `host=site,host=site`，默认空串即单站。
     * 一个部署服务多个域名时配置，动态页面以环境变量 PLAUSIBLE_SITES 为准（docs/analytics.md §4）。
     */
    readonly plausibleSites: string
    /**
     * 同上，只用于 selfhost 预渲染：可选的 pvuv.ai 页面统计。pvuvSite 为单站 site id（多站时兜底未登记域名），
     * pvuvSites 为 `host=siteId,host=siteId` 映射；默认空串即不统计。动态页面以环境变量 PVUV_SITE / PVUV_SITES 为准。
     */
    readonly pvuvSite: string
    readonly pvuvSites: string
    /** Clarity 热力图项目 ID，留空即关闭（默认）；会录制会话，不作为转化真相源，启用前更新隐私政策 */
    readonly clarityProjectId: string
  }
}

type Section<K extends keyof TemplateConfig> = TemplateConfig[K]

/** `defineTemplateConfig` 的输入：`app` 必填，其余各项均可省略，嵌套对象可只写部分字段。 */
export interface TemplateConfigInput<L extends string = DefaultLocale> {
  app: Omit<Section<'app'>, 'sameAs'> & Partial<Pick<Section<'app'>, 'sameAs'>>
  sites?: Readonly<Record<string, SiteDeclaration>>
  i18n?: {
    enabled?: boolean
    locales?: readonly L[]
    /** 必须是 `locales` 之一；省略时取 `locales[0]` */
    defaultLocale?: NoInfer<L>
    untranslated?: UntranslatedMode
    rememberHomeLocale?: boolean
  }
  tenancy?: Partial<Section<'tenancy'>>
  auth?: Partial<Section<'auth'>>
  billing?: Partial<Omit<Section<'billing'>, 'overage'>> & {
    overage?: Partial<Section<'billing'>['overage']>
  }
  credits?: Partial<Section<'credits'>>
  admin?: Partial<Section<'admin'>>
  shareCards?: Partial<Section<'shareCards'>>
  marketing?: {
    enabled?: boolean
    pricingPreview?: boolean
    stats?: {
      items?: readonly MarketingStat<NoInfer<L>>[]
      source?: LocalizedText<NoInfer<L>> | null
    }
    steps?: readonly MarketingStep<NoInfer<L>>[]
    products?: readonly MarketingProduct<NoInfer<L>>[]
    aiEntry?: Partial<TemplateConfig['marketing']['aiEntry']>
    performance?: Partial<MarketingPerformance>
  }
  seo?: { linking?: SeoLinkingInput }
  ui?: Partial<Section<'ui'>>
  ai?: Partial<Omit<Section<'ai'>, 'defaultPricingMode' | 'text'>> & {
    text?: z.input<typeof textConfigSchema>
    defaultPricingMode?: Partial<Section<'ai'>['defaultPricingMode']>
  }
  plugins?: Section<'plugins'>
  features?: Partial<Section<'features'>>
  analytics?: Partial<Section<'analytics'>>
}

/** 除 `app` 外的默认值，与 docs/02-project-structure.md §3 草案一致。 */
export const templateConfigDefaults = {
  sites: {},
  i18n: {
    enabled: true,
    locales: ['en', 'zh'],
    defaultLocale: 'en',
    untranslated: 'hide',
    rememberHomeLocale: false,
  },
  tenancy: { multiTenant: false, maxWorkspacesPerUser: 5 },
  auth: {
    emailPassword: true,
    requireEmailVerification: false,
    emailOtp: true,
    magicLink: false,
    oauth: ['google', 'github'],
    twoFactor: false,
    turnstile: true,
    sessionDays: 30,
  },
  billing: {
    enabled: true,
    appId: null,
    statementSuffix: null,
    providers: ['stripe', 'paypal'],
    currency: 'usd',
    signupBonusCredits: 100,
    pastDueGraceDays: 7,
    subscriptionCreditGraceHours: 24,
    overage: { maxRatio: 0.2, maxCredits: 50, dailyBudgetPerWorkspace: 200 },
    refundWindowDays: 30,
  },
  credits: { enabled: true, dailyEnabled: false },
  admin: { stepUpMinutes: 10, timeZone: 'Asia/Shanghai', testEmailDomains: [] },
  shareCards: { defaultTtlDays: 90 },
  marketing: {
    enabled: true,
    pricingPreview: false,
    stats: { items: [], source: null },
    steps: [],
    products: [],
    aiEntry: { enabled: false, href: '/app' },
    performance: { hydration: 'eager', criticalCss: 'full', homeScriptGzipBudget: null },
  },
  seo: {
    linking: {
      mode: 'report',
      thresholds: {
        headerLinksMin: 3,
        headerLinksMax: 7,
        groupBodyLinksMin: 2,
        maxDepth: 3,
        moneyInlinksMin: 3,
        footerLinksMax: 10,
      },
      bannedAnchors: [],
      moneyPages: [],
      sisterDomains: [],
      series: [],
      hubPageSize: 100,
      groupLinksMax: 5,
      sites: [],
      languageCookies: [],
      xDefaultLocales: [],
      promptMarkers: [],
    },
  },
  ui: { preset: 'neutral', shape: 'rounded', density: 'default', appLayout: 'sidebar' },
  ai: {
    text: {
      enabled: true,
      thinking: { default: 'off', userToggle: false },
      reasoning: { display: false },
      failedReplyRefund: 'no-visible-output',
      followUps: { enabled: false, charge: false, count: 3, modelKey: null },
    },
    image: true,
    video: true,
    defaultPricingMode: { text: 'token', image: 'per_call', video: 'per_call' },
  },
  plugins: {},
  features: {
    analytics: 'plausible',
    publicApi: false,
    blog: true,
    docs: false,
    waitlist: false,
    newsletter: false,
    guides: false,
  },
  analytics: {
    cloudflareToken: '',
    posthogKey: '',
    posthogHost: 'https://us.i.posthog.com',
    plausibleDomain: '',
    plausibleHost: '',
    plausibleSites: '',
    pvuvSite: '',
    pvuvSites: '',
    clarityProjectId: '',
  },
} as const satisfies Omit<TemplateConfig<DefaultLocale>, 'app'>

/** 每种语言下文案都非空（字符串形式视为所有语言共用） */
function filled(text: LocalizedText, locales: readonly string[]): boolean {
  if (typeof text === 'string') return text.trim() !== ''
  const record: Readonly<Record<string, string | undefined>> = text
  return locales.every((locale) => (record[locale] ?? '').trim() !== '')
}

/** 营销区块的展示文案与链接不能为空：空串会渲染出空格子或无效按钮 */
function validateMarketing(marketing: TemplateConfig['marketing'], locales: readonly string[]) {
  const fail = (path: string) => {
    throw new RangeError(`template config: marketing.${path} must not be empty`)
  }
  marketing.stats.items.forEach((item, i) => {
    if (!filled(item.value, locales)) fail(`stats.items[${i}].value`)
    if (!filled(item.label, locales)) fail(`stats.items[${i}].label`)
  })
  marketing.steps.forEach((step, i) => {
    if (!filled(step.title, locales)) fail(`steps[${i}].title`)
  })
  marketing.products.forEach((product, i) => {
    if (!filled(product.title, locales)) fail(`products[${i}].title`)
    if (!filled(product.primary.label, locales)) fail(`products[${i}].primary.label`)
    if (!product.primary.href.trim()) fail(`products[${i}].primary.href`)
    if (!product.secondaryHref.trim()) fail(`products[${i}].secondaryHref`)
    if (product.secondaryLabel !== undefined && !filled(product.secondaryLabel, locales))
      fail(`products[${i}].secondaryLabel`)
  })
}

/**
 * 合并并校验内链配置：禁用词与内置词取并集（项目只能增补），其余数组整体替换。
 * 对已解析的配置再次调用结果不变；构建后链接图检查（apps/web/scripts/check-links.mjs）也用它补全默认值。
 */
export function resolveSeoLinking(input: SeoLinkingInput | undefined): SeoLinkingConfig {
  const d = templateConfigDefaults.seo.linking
  const fail = (message: string): never => {
    throw new RangeError(`template config: seo.linking.${message}`)
  }
  const thresholds = { ...d.thresholds, ...input?.thresholds }
  // 与内置词重复的增补不再列出
  const banned = new Map<string, string>(
    defaultBannedAnchors.map((word) => [word.toLowerCase(), ''] as const),
  )
  for (const word of input?.bannedAnchors ?? []) {
    const trimmed = word.trim()
    if (!trimmed) fail('bannedAnchors must not contain empty entries')
    if (!banned.has(trimmed.toLowerCase())) banned.set(trimmed.toLowerCase(), trimmed)
  }
  const linking: SeoLinkingConfig = {
    mode: input?.mode ?? d.mode,
    thresholds,
    bannedAnchors: [...banned.values()].filter(Boolean),
    moneyPages: input?.moneyPages ?? d.moneyPages,
    // 主机名不区分大小写，统一小写便于检查脚本直接比较
    sisterDomains: (input?.sisterDomains ?? d.sisterDomains).map((host) => host.toLowerCase()),
    series: (input?.series ?? d.series).map((series) => ({
      group: series.group,
      orderBy: series.orderBy ?? 'declared',
    })),
    hubPageSize: input?.hubPageSize ?? d.hubPageSize,
    groupLinksMax: input?.groupLinksMax ?? d.groupLinksMax,
    // 主机名不区分大小写；未声明 previewHost 时不写出该键，保持解析结果可重复解析且与 JSON 往返一致
    sites: (input?.sites ?? d.sites).map((site) => ({
      locales: [...site.locales],
      ...(site.previewHost !== undefined && { previewHost: site.previewHost.toLowerCase() }),
      ...(site.hosts !== undefined && { hosts: site.hosts.map((host) => host.toLowerCase()) }),
      ...(site.defaultLocale !== undefined && { defaultLocale: site.defaultLocale }),
      ...(site.xDefaultLocales !== undefined && { xDefaultLocales: [...site.xDefaultLocales] }),
    })),
    languageCookies: [...(input?.languageCookies ?? d.languageCookies)],
    xDefaultLocales: [...(input?.xDefaultLocales ?? d.xDefaultLocales)],
    // 属性名不区分大小写，统一小写便于检查脚本直接比较
    promptMarkers: (input?.promptMarkers ?? d.promptMarkers).map((name) => name.toLowerCase()),
  }
  if (!['report', 'enforce'].includes(linking.mode)) fail("mode must be 'report' or 'enforce'")
  const count = (value: number, path: string, min = 0) => {
    if (!Number.isInteger(value) || value < min)
      fail(`${path} must be an integer of at least ${min}`)
  }
  for (const key of Object.keys(d.thresholds) as (keyof typeof thresholds)[])
    count(thresholds[key], `thresholds.${key}`)
  if (thresholds.headerLinksMin > thresholds.headerLinksMax)
    fail('thresholds.headerLinksMin must not exceed headerLinksMax')
  count(linking.hubPageSize, 'hubPageSize', 1)
  count(linking.groupLinksMax, 'groupLinksMax', 1)
  // 地址统一写不带语言前缀、以 / 开头的 path，与 SeoPage.path 一致
  const path = (value: string, where: string) => {
    if (!value.startsWith('/') || value.startsWith('//') || /[?#]/.test(value))
      fail(`${where} must be a site path starting with / (got ${JSON.stringify(value)})`)
  }
  for (const page of linking.moneyPages) path(page, 'moneyPages')
  for (const host of linking.sisterDomains)
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host))
      fail(`sisterDomains must be bare host names (got ${JSON.stringify(host)})`)
  // x-default 偏好：非空、不重复；语言是否已配置由 defineTemplateConfig 校验（这里不知道 i18n.locales）
  const xDefaults = (list: readonly string[], where: string) => {
    if (new Set(list).size !== list.length) fail(`${where} must not repeat a locale`)
    for (const locale of list) if (!locale) fail(`${where} must not contain empty entries`)
  }
  xDefaults(linking.xDefaultLocales, 'xDefaultLocales')
  // HTML 属性名（小写），可带结尾 `*` 表示前缀
  for (const name of linking.promptMarkers)
    if (!/^[a-z_:][a-z0-9_.:-]*\*?$/.test(name))
      fail(`promptMarkers must be HTML attribute names (got ${JSON.stringify(name)})`)
  const siteLocales = new Set<string>()
  const previewHosts = new Set<string>()
  const siteHosts = new Set<string>()
  for (const site of linking.sites) {
    if (site.locales.length === 0) fail('sites[].locales must not be empty')
    for (const locale of site.locales) {
      if (!locale) fail('sites[].locales must not contain empty entries')
      if (siteLocales.has(locale)) fail(`sites lists locale ${locale} more than once`)
      siteLocales.add(locale)
    }
    if (
      site.defaultLocale !== undefined &&
      site.defaultLocale !== null &&
      !site.locales.includes(site.defaultLocale)
    )
      fail(`sites[].defaultLocale ${site.defaultLocale} must be one of that site's locales or null`)
    if (site.xDefaultLocales !== undefined)
      xDefaults(site.xDefaultLocales, 'sites[].xDefaultLocales')
    // 生产主机名与 sisterDomains 相同的写法：小写裸主机名，不带协议、端口或路径
    for (const host of site.hosts ?? []) {
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host))
        fail(`sites[].hosts must be bare host names (got ${JSON.stringify(host)})`)
      if (siteHosts.has(host)) fail(`sites lists host ${host} more than once`)
      siteHosts.add(host)
    }
    const host = site.previewHost
    if (host === undefined) continue
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host))
      fail(`sites[].previewHost must be a bare host name (got ${JSON.stringify(host)})`)
    if (previewHosts.has(host)) fail(`sites declares previewHost ${host} more than once`)
    previewHosts.add(host)
  }
  // Cookie 名为 RFC 6265 的 token
  for (const name of linking.languageCookies)
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name))
      fail(`languageCookies must be cookie names (got ${JSON.stringify(name)})`)
  const groups = new Set<string>()
  for (const series of linking.series) {
    path(series.group, 'series[].group')
    if (groups.has(series.group)) fail(`series declares ${series.group} more than once`)
    groups.add(series.group)
    if (!['declared', 'date', 'titleMain'].includes(series.orderBy))
      fail("series[].orderBy must be 'declared', 'date' or 'titleMain'")
  }
  return linking
}

function isHttpsUrl(value: unknown): value is string {
  // 空白、控制字符与 `用户名@` 会原样写进公开页面
  return (
    typeof value === 'string' &&
    /^https:\/\/[^\s\p{Cc}/@\\]+(?:[/?#][^\s\p{Cc}]*)?$/u.test(value) &&
    URL.canParse(value)
  )
}

/** 合并用户配置与默认值；数组整体替换，不与默认值合并。 */
function isEmailDomain(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(value)
  )
}

/**
 * 内置的测试邮箱域名：RFC 2606 / 6761 保留的示例域名，真实用户收不到这些邮箱。不含 `.invalid`：
 * 删号后的邮箱改写为 `deleted+<id>@invalid`，不能因此被当成测试账号。
 */
export const BUILTIN_TEST_EMAIL_DOMAINS = [
  'example.com',
  'example.net',
  'example.org',
  'test',
  'example',
] as const

/** 邮箱域名的统一写法：去首尾空白、转小写、去一个尾点。迁移补标与后台按域名查找用 SQL 写了同一规则 */
export const normalizeEmailDomain = (domain: string) =>
  domain.trim().toLowerCase().replace(/\.$/, '')

/**
 * 邮箱是否属于测试域名：`@` 之后的域名（不区分大小写）等于或是内置示例域名、配置域名之一的子域。
 * 只看域名，不按本地部分是否含 test 猜测。
 */
export function isTestAccountEmail(email: string, configured: readonly string[]): boolean {
  const at = email.lastIndexOf('@')
  if (at < 0) return false
  const domain = normalizeEmailDomain(email.slice(at + 1))
  return [...BUILTIN_TEST_EMAIL_DOMAINS, ...configured].some(
    (entry) => domain === entry || domain.endsWith(`.${entry}`),
  )
}

function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false
  // 新版 Intl 也接受「+01:00」这类固定偏移，但它不随夏令时变化，后台时区只收 IANA 名称
  if (/^[+-]\d/.test(value)) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

function resolveSites(
  input: Readonly<Record<string, SiteDeclaration>> | undefined,
): Readonly<Record<string, SiteDeclaration>> {
  if (input === undefined) return {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new RangeError('template config: sites must be an object keyed by site id')
  }
  const entries = Object.entries(input)
  if (entries.length === 0) return {}
  if (entries.length === 1) {
    throw new RangeError(
      'template config: sites must declare at least 2 sites (leave empty {} for single-site)',
    )
  }
  if (entries.length > MAX_CONFIGURED_SITES) {
    throw new RangeError(
      `template config: sites supports at most ${MAX_CONFIGURED_SITES} sites (got ${entries.length})`,
    )
  }
  const seenHosts = new Set<string>()
  const normalizedOwner = new Map<string, string>()
  const resolved: Record<string, SiteDeclaration> = {}
  for (const [siteId, decl] of entries) {
    if (siteId === 'default') {
      throw new RangeError(
        "template config: sites.default is not a valid site id ('default' 是保留键，请换一个站点 ID)",
      )
    }
    if (RESERVED_SITE_IDS.has(siteId) || !SITE_ID_PATTERN.test(siteId)) {
      throw new RangeError(
        `template config: sites.${siteId} is not a valid site id (expected /^[a-z0-9][a-z0-9-]{0,31}$/ and not 'all', 'default', or '${UNASSIGNED_SITE}')`,
      )
    }
    if (typeof decl !== 'object' || decl === null || Array.isArray(decl)) {
      throw new RangeError(`template config: sites.${siteId} must be an object`)
    }
    if (!Array.isArray(decl.hosts) || decl.hosts.length === 0) {
      throw new RangeError(`template config: sites.${siteId}.hosts must be a non-empty array`)
    }
    const hosts: string[] = []
    for (const rawHost of decl.hosts) {
      if (typeof rawHost !== 'string') {
        throw new RangeError(`template config: sites.${siteId}.hosts entries must be strings`)
      }
      const host = rawHost.toLowerCase()
      if (!SITE_HOST_PATTERN.test(host)) {
        throw new RangeError(
          `template config: sites.${siteId}.hosts must be bare host names (got ${JSON.stringify(rawHost)})`,
        )
      }
      if (seenHosts.has(host)) {
        throw new RangeError(`template config: sites lists host ${host} more than once`)
      }
      const normalized = normalizeSiteHost(host)
      const owner = normalizedOwner.get(normalized)
      if (owner !== undefined && owner !== siteId) {
        throw new RangeError(
          `template config: sites.${siteId}.hosts host ${host} conflicts with sites.${owner}`,
        )
      }
      seenHosts.add(host)
      normalizedOwner.set(normalized, siteId)
      hosts.push(host)
    }
    if (typeof decl.name !== 'string' || decl.name.trim() === '') {
      throw new RangeError(`template config: sites.${siteId}.name must not be empty`)
    }
    let names: Record<string, string> | undefined
    if (decl.names !== undefined) {
      if (typeof decl.names !== 'object' || decl.names === null || Array.isArray(decl.names)) {
        throw new RangeError(`template config: sites.${siteId}.names must be an object`)
      }
      names = {}
      for (const [locale, label] of Object.entries(decl.names)) {
        if (!locale.trim() || typeof label !== 'string' || label.trim() === '') {
          throw new RangeError(`template config: sites.${siteId}.names.${locale} must not be empty`)
        }
        names[locale] = label.trim()
      }
    }
    resolved[siteId] = {
      hosts,
      name: decl.name.trim(),
      ...(names !== undefined ? { names } : {}),
    }
  }
  return resolved
}

/** 是否为同部署多站配置（至少声明 2 个站点） */
export function isMultiSite(config: Pick<TemplateConfig, 'sites'>): boolean {
  return Object.keys(config.sites).length >= 2
}

/** 已配置的站点 ID 列表（单站为空数组） */
export function configuredSiteIds(config: Pick<TemplateConfig, 'sites'>): readonly string[] {
  return Object.keys(config.sites)
}

/** 按请求 Host 解析所属站点 ID；规范化后匹配已配置 `hosts`，未命中返回 `null` */
export function resolveSiteByHost(
  config: Pick<TemplateConfig, 'sites'>,
  host: string | null | undefined,
): string | null {
  if (!host) return null
  const normalized = normalizeSiteHost(host)
  if (!normalized) return null
  for (const [siteId, decl] of Object.entries(config.sites)) {
    if (decl.hosts.some((declared) => normalizeSiteHost(declared) === normalized)) return siteId
  }
  return null
}

/** 读取站点展示名：按 locale 匹配 `names`（支持 `zh-CN` 回落到 `zh`），否则返回默认 `name`；未知站点返回原 ID */
export function siteDisplayName(
  config: Pick<TemplateConfig, 'sites'>,
  siteId: string,
  locale?: string,
): string {
  const decl = Object.hasOwn(config.sites, siteId) ? config.sites[siteId] : undefined
  if (!decl) return siteId
  if (locale && decl.names) {
    if (Object.hasOwn(decl.names, locale) && decl.names[locale]) return decl.names[locale]
    const lower = locale.toLowerCase()
    const base = lower.split(/[-_]/)[0]
    for (const [key, value] of Object.entries(decl.names)) {
      if (key.toLowerCase() === lower) return value
    }
    if (base) {
      for (const [key, value] of Object.entries(decl.names)) {
        if (key.toLowerCase() === base) return value
      }
    }
  }
  return decl.name
}

export function defineTemplateConfig<const L extends string = DefaultLocale>(
  input: TemplateConfigInput<L>,
): TemplateConfig<L> {
  const d = templateConfigDefaults
  // 未提供 locales 时 L 取默认值 DefaultLocale，因此默认 locales 的类型与 L 一致
  const locales = input.i18n?.locales ?? (d.i18n.locales as readonly string[] as readonly L[])
  const defaultLocale = input.i18n?.defaultLocale ?? locales[0]
  if (defaultLocale === undefined) {
    throw new RangeError('template config: i18n.locales must not be empty')
  }
  if (!locales.includes(defaultLocale)) {
    throw new RangeError('template config: i18n.defaultLocale must be one of i18n.locales')
  }

  const config: TemplateConfig<L> = {
    app: { ...input.app, sameAs: input.app.sameAs ?? [] },
    sites: resolveSites(input.sites),
    i18n: {
      enabled: input.i18n?.enabled ?? d.i18n.enabled,
      locales,
      defaultLocale,
      untranslated: input.i18n?.untranslated ?? (d.i18n.untranslated as UntranslatedMode),
      rememberHomeLocale: input.i18n?.rememberHomeLocale ?? d.i18n.rememberHomeLocale,
    },
    tenancy: { ...d.tenancy, ...input.tenancy },
    auth: { ...d.auth, ...input.auth },
    billing: {
      ...d.billing,
      ...input.billing,
      overage: { ...d.billing.overage, ...input.billing?.overage },
    },
    credits: { ...d.credits, ...input.credits },
    admin: { ...d.admin, ...input.admin },
    shareCards: { ...d.shareCards, ...input.shareCards },
    marketing: {
      enabled: input.marketing?.enabled ?? d.marketing.enabled,
      pricingPreview: input.marketing?.pricingPreview ?? d.marketing.pricingPreview,
      stats: { ...d.marketing.stats, ...input.marketing?.stats },
      steps: input.marketing?.steps ?? d.marketing.steps,
      products: input.marketing?.products ?? d.marketing.products,
      aiEntry: { ...d.marketing.aiEntry, ...input.marketing?.aiEntry },
      performance: { ...d.marketing.performance, ...input.marketing?.performance },
    },
    seo: { linking: resolveSeoLinking(input.seo?.linking) },
    ui: uiConfigSchema.parse({ ...d.ui, ...input.ui }),
    ai: {
      ...d.ai,
      ...input.ai,
      text: textConfigSchema.parse(input.ai?.text ?? {}),
      defaultPricingMode: { ...d.ai.defaultPricingMode, ...input.ai?.defaultPricingMode },
    },
    plugins: input.plugins ?? d.plugins,
    features: { ...d.features, ...input.features },
    analytics: { ...d.analytics, ...input.analytics },
  }

  // 插件 id 与配置段形状；未知 id、依赖与配置段内容由 resolvePlugins 对照插件清单校验
  if (
    typeof config.plugins !== 'object' ||
    config.plugins === null ||
    Array.isArray(config.plugins)
  )
    throw new RangeError('template config: plugins must be an object keyed by plugin id')
  for (const [id, section] of Object.entries(config.plugins)) {
    if (!/^[a-z][a-z0-9-]*$/.test(id))
      throw new RangeError(`template config: plugins.${id} is not a valid plugin id`)
    if (typeof section !== 'object' || section === null || Array.isArray(section))
      throw new RangeError(`template config: plugins.${id} must be an object (use {} for defaults)`)
  }
  // 多站部署下 plugins.studio.sites 的键必须是顶层 sites 的子集且不得使用保留键 default，避免写出无法作为 MCP 参数的站点归属
  const studioSites = (config.plugins.studio as { sites?: unknown } | undefined)?.sites
  if (
    isMultiSite(config) &&
    studioSites &&
    typeof studioSites === 'object' &&
    !Array.isArray(studioSites)
  ) {
    const configured = Object.keys(config.sites)
    for (const key of Object.keys(studioSites)) {
      if (key === 'default') {
        throw new RangeError(
          "template config: plugins.studio.sites.default is not allowed ('default' 是保留键，请换一个站点 ID)",
        )
      }
      if (!Object.hasOwn(config.sites, key)) {
        throw new RangeError(
          `template config: plugins.studio.sites.${key} must match a site ID declared in top-level sites (configured: ${configured.join(', ')})`,
        )
      }
    }
  }

  // 配置文件可能由 JS 或生成器写入，运行时再校验一次取值
  if (!Array.isArray(config.app.sameAs) || !config.app.sameAs.every(isHttpsUrl))
    throw new RangeError(
      "template config: app.sameAs must be a list of absolute https URLs such as 'https://github.com/acme'",
    )
  const stepUpMinutes = config.admin.stepUpMinutes
  if (!Number.isInteger(stepUpMinutes) || stepUpMinutes < 1 || stepUpMinutes > 60)
    throw new RangeError('template config: admin.stepUpMinutes must be an integer from 1 to 60')
  if (!isTimeZone(config.admin.timeZone))
    throw new RangeError(
      "template config: admin.timeZone must be an IANA time zone such as 'Asia/Shanghai' or 'UTC'",
    )
  if (
    !Array.isArray(config.admin.testEmailDomains) ||
    !config.admin.testEmailDomains.every(isEmailDomain)
  )
    throw new RangeError(
      "template config: admin.testEmailDomains must be lowercase domains such as 'bots.example-corp.io' (no '@')",
    )
  const sessionDays = config.auth.sessionDays
  if (!Number.isInteger(sessionDays) || sessionDays < 1 || sessionDays > 365)
    throw new RangeError('template config: auth.sessionDays must be an integer from 1 to 365')
  if (!['hide', 'fallback'].includes(config.i18n.untranslated))
    throw new RangeError("template config: i18n.untranslated must be 'hide' or 'fallback'")
  if (typeof config.i18n.rememberHomeLocale !== 'boolean')
    throw new RangeError('template config: i18n.rememberHomeLocale must be a boolean')

  for (const site of config.seo.linking.sites)
    for (const locale of site.locales)
      if (!(locales as readonly string[]).includes(locale))
        throw new RangeError(
          `template config: seo.linking.sites locale ${locale} must be one of i18n.locales`,
        )
  const { linking } = config.seo
  for (const list of [
    linking.xDefaultLocales,
    ...linking.sites.map((site) => site.xDefaultLocales),
  ])
    for (const locale of list ?? [])
      if (!(locales as readonly string[]).includes(locale))
        throw new RangeError(
          `template config: seo.linking xDefaultLocales locale ${locale} must be one of i18n.locales`,
        )

  const ttlDays = config.shareCards.defaultTtlDays
  if (ttlDays !== null && (!Number.isInteger(ttlDays) || ttlDays <= 0)) {
    throw new RangeError(
      'template config: shareCards.defaultTtlDays must be a positive integer or null',
    )
  }

  // 背书条桌面端按 4 列排布；数值为空串时会渲染出空格子
  if (config.marketing.stats.items.length > 4) {
    throw new RangeError('template config: marketing.stats.items allows at most 4 entries')
  }
  validateMarketing(config.marketing, config.i18n.locales)
  const performance = config.marketing.performance
  if (!['eager', 'after-paint'].includes(performance.hydration))
    throw new RangeError(
      "template config: marketing.performance.hydration must be 'eager' or 'after-paint'",
    )
  if (!['full', 'used'].includes(performance.criticalCss))
    throw new RangeError(
      "template config: marketing.performance.criticalCss must be 'full' or 'used'",
    )
  const budget = performance.homeScriptGzipBudget
  if (budget !== null && !(Number.isInteger(budget) && budget > 0))
    throw new RangeError(
      'template config: marketing.performance.homeScriptGzipBudget must be a positive integer or null',
    )

  const { appId } = config.billing
  if (appId !== null && (typeof appId !== 'string' || !BILLING_APP_ID_PATTERN.test(appId))) {
    throw new RangeError(
      'template config: billing.appId must be null or 2–16 lowercase letters, digits or hyphens, starting with a letter or digit',
    )
  }
  const { statementSuffix } = config.billing
  if (
    statementSuffix !== null &&
    (typeof statementSuffix !== 'string' ||
      !/^[A-Z0-9](?:[A-Z0-9 ]{0,8}[A-Z0-9])?$/.test(statementSuffix) ||
      statementSuffix.length < 2 ||
      !/[A-Z]/.test(statementSuffix))
  ) {
    throw new RangeError(
      'template config: billing.statementSuffix must be null or 2–10 uppercase Latin letters, digits or spaces with at least one letter (no leading or trailing space), e.g. "GANJIDAY"',
    )
  }
  if (config.billing.enabled && !config.credits.enabled) {
    throw new RangeError('template config: billing.enabled requires credits.enabled')
  }
  // 开收费后用真实套餐的价格，预告留着就成了两套价格
  if (config.billing.enabled && config.marketing.pricingPreview) {
    throw new RangeError(
      'template config: billing.enabled and marketing.pricingPreview are mutually exclusive: set marketing.pricingPreview to false once billing is on, or keep billing off while previewing prices（正式收费与预告价格二选一）',
    )
  }
  // AI 沿用套餐授权和积分结算；关闭计费时不能以隐式额度绕过这两个前置条件。
  if (config.ai.text.enabled || config.ai.image || config.ai.video) {
    if (!config.billing.enabled || !config.credits.enabled) {
      throw new RangeError('template config: AI requires billing.enabled and credits.enabled')
    }
  }

  return config
}
