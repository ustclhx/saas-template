import { isMultiSite } from '@saas/config'
import {
  Badge,
  Button,
  Separator,
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@saas/ui'
import { Menu, X } from '@saas/ui/icons'
import {
  createFileRoute,
  isNotFound,
  Link,
  Outlet,
  useLocation,
  useRouterState,
} from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { getAdminViewer } from '../../features/admin/admin.functions.ts'
import {
  AdminLanguageMenu,
  AdminThemeToggle,
  useAdminDocumentLang,
} from '../../features/admin/admin-preferences.tsx'
import { applyAdminLocale } from '../../features/admin/apply-admin-locale.ts'
import { ADMIN_COPY } from '../../features/admin/copy.ts'
import {
  type AdminNavSection,
  findAdminSection,
  getAdminSections,
  sectionCount,
} from '../../features/admin/nav.ts'
import { getStepUpStatus } from '../../features/admin/step-up/step-up.functions.ts'
import {
  StepUpProvider,
  StepUpRescueBanner,
  StepUpVerifiedChip,
} from '../../features/admin/step-up/step-up-provider.tsx'
import { applyAdminReferenceTime } from '../../features/admin/time.ts'
import { ADMIN_UNAVAILABLE } from '../../features/admin/unavailable.ts'
import { signOut as signOutClient } from '../../features/auth/auth-client.ts'
import { useSignedInHint } from '../../features/i18n/signed-in.ts'
import { m } from '../../paraglide-admin/messages.js'
import { templateConfig } from '../../server/template-config.ts'

// 后台布局：守卫在 server function 中执行（requireFreshSession + admin 角色），
// 不满足时整个 /admin/** 返回 404（tasks.md 5.1）。
// 侧栏导航见 features/admin/nav.ts（add-admin-console tasks.md 1.3）。
export const Route = createFileRoute('/admin')({
  // 后台语言由服务端解析、随管理员信息返回；在渲染后台文案前交给浏览器端运行时（不写 Cookie）。
  // beforeLoad 与 head 在不拆分的路由代码里，会进所有页面（含首页）的水合脚本：后台文案运行时与标题文案
  // 都经 import() 按需加载，这里不静态导入后台文案（admin-charts-console 任务 5.4，check-home-bundle 守着）
  beforeLoad: async () => {
    // 非管理员仍是 404；鉴权读不出（数据库暂时连不上）时不进后台，显示可重试的错误页
    const admin = await getAdminViewer().catch((error: unknown) => {
      if (isNotFound(error)) throw error
      throw new Error(ADMIN_UNAVAILABLE)
    })
    const { bootAdminLayout } = await import('../../features/admin/layout-boot.ts')
    return { admin, title: bootAdminLayout(admin.locale, admin.now) }
  },
  // 顶部验证状态、救援警示与导航计数；读取失败时降级为不显示，不影响后台页面
  // loader 不在 TanStack 默认的按路由拆包范围内：导航计数经 import() 加载，避免插件 server fn 进入所有页面的入口包
  loader: async () => {
    const [stepUp, navCounts] = await Promise.all([
      getStepUpStatus().catch(() => null),
      import('../../features/admin/nav.ts').then(({ loadAdminNavCounts }) => loadAdminNavCounts()),
    ])
    return { stepUp, navCounts }
  },
  head: ({ match }) => ({ meta: [{ title: match.context.title }] }),
  component: AdminLayout,
})

function AdminLayout() {
  useSignedInHint()
  const { admin } = Route.useRouteContext()
  // 水合时路由上下文来自服务端，不一定重新执行 beforeLoad：渲染前再设置一次（相同时不做事）
  applyAdminLocale(admin.locale)
  applyAdminReferenceTime(admin.now)
  useAdminDocumentLang()
  // 只有当前画面已切到分站概况的骨架才由骨架播报；首次加载分包和重试仍显示布局提示。
  const showLoading = useRouterState({
    select: (state) => {
      const overview = isMultiSite(templateConfig)
        ? state.matches.find((match) => match.routeId === '/admin/')
        : undefined
      // 重试刷新已显示的数据时，路由只标记该页正在重新读取。
      return (
        overview?.status !== 'pending' && (state.isLoading || overview?.isFetching === 'loader')
      )
    },
  })
  const pathname = useLocation({ select: (location) => location.pathname })
  const { stepUp, navCounts } = Route.useLoaderData()
  const sections = getAdminSections(admin.navLabels)
  const current = findAdminSection(sections, pathname)
  return (
    <StepUpProvider status={stepUp}>
      <StepUpRescueBanner />
      <div className="flex min-h-screen flex-col md:flex-row">
        {/* 手机：顶部一行标题与菜单按钮，导航收进抽屉，内容首屏直接可见 */}
        <MobileBar sections={sections} current={current?.section.id} counts={navCounts} />
        {/* 外层随正文拉伸提供整列背景与分隔线，内层在桌面端吸顶，底部控件始终可见 */}
        <div className="hidden bg-muted/30 md:block md:w-60 md:shrink-0 md:border-r">
          <aside className="flex min-w-0 flex-col gap-4 p-4 md:sticky md:top-0 md:h-screen md:overflow-y-auto">
            <AdminHeading email={admin.email} />
            <SectionNav sections={sections} current={current?.section.id} counts={navCounts} />
            <AdminControls />
          </aside>
        </div>
        <main className="min-w-0 max-w-7xl flex-1 p-4 sm:p-6">
          <div className="mb-4 flex justify-end empty:hidden">
            <StepUpVerifiedChip />
          </div>
          {current && current.section.tabs.length > 1 && (
            <SectionTabs section={current.section} active={current.tab.to} counts={navCounts} />
          )}
          {showLoading && (
            <p role="status" className="mb-4 text-muted-foreground text-body">
              {m.admin_loading_page()}
            </p>
          )}
          <Outlet />
        </main>
      </div>
    </StepUpProvider>
  )
}

/**
 * 高亮由布局按地址算出（findAdminSection）；链接自身的激活判断只认完全相同的路径，
 * 否则 /admin 会在每个子页面都被标成当前页
 */
const EXACT = { exact: true, includeSearch: false } as const

interface NavProps {
  sections: readonly AdminNavSection[]
  current: string | undefined
  counts: Record<string, number>
  onNavigate?: () => void
}

function AdminHeading({ email }: { email: string }) {
  return (
    <header className="flex flex-col gap-1">
      <h1 className="font-semibold text-title">{ADMIN_COPY.heading}</h1>
      <SignedInAs email={email} />
    </header>
  )
}

/** 当前登录账号只占一行，长邮箱末尾省略，悬停可看全 */
function SignedInAs({ email }: { email: string }) {
  const text = `${ADMIN_COPY.signedInAs} ${email}`
  return (
    <p className="truncate text-muted-foreground text-caption" title={text}>
      {text}
    </p>
  )
}

function CountBadge({ count }: { count: number }) {
  return count > 0 ? (
    <Badge color="accent" size="compact">
      {count}
    </Badge>
  ) : null
}

/** 侧栏（与手机抽屉）的 8 个栏目；栏目入口是第一个标签，徽标为下属标签的待处理数量之和 */
function SectionNav({ sections, current, counts, onNavigate }: NavProps) {
  return (
    <nav aria-label={ADMIN_COPY.nav.label}>
      <ul className="flex flex-col gap-2 md:gap-1">
        {sections.map((section) => {
          const [entry] = section.tabs
          if (!entry) return null
          const { label: _label, matches: _matches, ...link } = entry
          const active = section.id === current
          return (
            <li key={section.id}>
              <Link
                {...link}
                activeOptions={EXACT}
                onClick={onNavigate}
                aria-current={active ? 'page' : undefined}
                className={`flex min-h-11 items-center gap-2 rounded-md px-3 py-1.5 text-body hover:bg-hover md:min-h-0 ${active ? 'bg-active font-medium' : ''}`}
              >
                <span className="min-w-0 flex-1">{section.label}</span>
                <CountBadge count={sectionCount(section, counts)} />
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

/** 右缘渐隐占标签条宽度的比例，与 mask-r-from-85% 对应 */
const FADE = 0.15

const canScrollRight = (el: HTMLElement) => el.scrollLeft + el.clientWidth < el.scrollWidth - 1

/** 同栏目页面顶部的页内标签（AdminSectionTabs）：由布局按当前地址渲染，页面自己不写 */
function SectionTabs({
  section,
  active,
  counts,
}: {
  section: AdminNavSection
  active: string
  counts: Record<string, number>
}) {
  // 能向右滑时右边缘渐隐，提示后面还有标签；滑到头或放得下时去掉
  const scroller = useRef<HTMLElement>(null)
  const [more, setMore] = useState(false)
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const observer = new ResizeObserver(() => setMore(canScrollRight(el)))
    // 标签条本身与里面的列表：窗口变宽、换栏目后标签变多都会重新判断
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [])
  // 打开页面或切换标签时，把选中的标签最小距离滚进可见区（右缘渐隐区也算不可见）
  // biome-ignore lint/correctness/useExhaustiveDependencies: 选中项随 active 变化，在 DOM 上按 aria-current 找
  useEffect(() => {
    const el = scroller.current
    const link = el?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!el || !link) return
    const strip = el.getBoundingClientRect()
    const tab = link.getBoundingClientRect()
    const fade = canScrollRight(el) ? strip.width * FADE : 0
    if (tab.left < strip.left) el.scrollLeft -= strip.left - tab.left
    else if (tab.right > strip.right - fade) el.scrollLeft += tab.right - (strip.right - fade)
    setMore(canScrollRight(el))
  }, [active])
  return (
    <nav
      ref={scroller}
      onScroll={(event) => setMore(canScrollRight(event.currentTarget))}
      aria-label={ADMIN_COPY.nav.tabs(section.label)}
      className={`mb-4 overflow-x-auto border-b ${more ? 'mask-r-from-85%' : ''}`}
    >
      <ul className="flex w-max gap-1">
        {section.tabs.map(({ label, matches: _matches, ...link }) => {
          const selected = link.to === active
          return (
            <li key={link.to}>
              <Link
                {...link}
                activeOptions={EXACT}
                aria-current={selected ? 'page' : undefined}
                className={`-mb-px flex min-h-11 items-center gap-2 whitespace-nowrap border-b-2 px-3 text-body md:min-h-9 ${selected ? 'border-foreground font-medium' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
              >
                {label}
                <CountBadge count={counts[link.to] ?? 0} />
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

/** 后台语言、深浅色、返回应用与登出（侧栏底部与手机抽屉共用） */
function AdminControls() {
  return (
    <div className="mt-auto flex flex-col gap-3">
      <Separator />
      <div className="flex flex-wrap items-center gap-2">
        <AdminLanguageMenu />
        <AdminThemeToggle />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button asChild variant="outline" size="sm">
          <Link to="/app">{ADMIN_COPY.backToApp}</Link>
        </Button>
        <SignOutButton />
      </div>
    </div>
  )
}

/** 手机（< md）顶部一行：标题与菜单按钮；抽屉里是栏目与底部控件，点链接后关闭，焦点回到菜单按钮 */
function MobileBar({ sections, current, counts }: Omit<NavProps, 'onNavigate'>) {
  const { admin } = Route.useRouteContext()
  const [open, setOpen] = useState(false)
  return (
    // 顶栏吸顶：页面滚动后菜单按钮仍在抽屉关闭按钮的位置，同一处开、同一处关
    <div className="sticky top-0 z-(--z-sticky) flex items-center justify-between gap-2 border-b bg-background px-4 py-1 md:hidden">
      <h1 className="font-semibold text-title">{ADMIN_COPY.heading}</h1>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={ADMIN_COPY.nav.openMenu}
          >
            <Menu aria-hidden />
          </Button>
        </SheetTrigger>
        {/* 抽屉与菜单按钮同侧滑出；关闭按钮与菜单按钮同位置同大小，同一处开、同一处关 */}
        <SheetContent
          side="right"
          showCloseButton={false}
          aria-describedby={undefined}
          className="gap-4 overflow-y-auto p-4"
        >
          <SheetClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute top-1 right-4 size-11"
              aria-label={ADMIN_COPY.nav.closeMenu}
            >
              <X aria-hidden />
            </Button>
          </SheetClose>
          <SheetHeader className="min-w-0 p-0 pr-12">
            <SheetTitle>{ADMIN_COPY.heading}</SheetTitle>
            <SignedInAs email={admin.email} />
          </SheetHeader>
          <SectionNav
            sections={sections}
            current={current}
            counts={counts}
            onNavigate={() => setOpen(false)}
          />
          <AdminControls />
        </SheetContent>
      </Sheet>
    </div>
  )
}

/** 与账号删除页一致：Better Auth 客户端登出后整页跳转到登录页，清掉所有客户端状态 */
function SignOutButton() {
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function signOut() {
    setBusy(true)
    setError('')
    try {
      const result = await signOutClient()
      if (result.error) throw new Error(result.error.message)
      window.location.assign('/login')
    } catch {
      setError(ADMIN_COPY.signOutFailed)
      setBusy(false)
    }
  }
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={!ready || busy}
        onClick={() => void signOut()}
      >
        {busy ? ADMIN_COPY.signingOut : ADMIN_COPY.signOut}
      </Button>
      {error && (
        <p role="alert" className="w-full text-destructive text-body">
          {error}
        </p>
      )}
    </>
  )
}
