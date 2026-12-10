import { Button } from '@saas/ui'
import { Link, Outlet } from '@tanstack/react-router'
import { m } from '../../paraglide/messages.js'
import { templateConfig } from '../../server/template-config.ts'
import { aiTextEnabled } from '../ai/text-enabled.ts'
import { DailyCreditsNotice } from '../credits/daily-notice.tsx'
import { NotificationBell } from '../notifications/bell.tsx'
import { type WorkspacePage, WorkspaceSwitcher } from '../workspace/components.tsx'
import { workspaceRoleLabel } from '../workspace/labels.ts'
import { AccountMenu } from './account-menu.tsx'
import type { AppNavItem } from './nav.ts'
import { resolveAppNav, TEMPLATE_NAV_IDS } from './registry.ts'

function navLink(item: AppNavItem, slug: string) {
  return (
    <Link
      key={item.id}
      to={item.to as '/app/$slug'}
      params={{ slug }}
      {...(item.search && { search: item.search as never })}
      className="underline"
    >
      {item.label()}
    </Link>
  )
}

/** 原有顶部布局（ui.appLayout: 'topbar'），结构与文案保持不变；另渲染项目注册的导航条目。
 * 通知入口改为与侧边栏布局相同的铃铛，完整列表在首页 #notifications；
 * 右上角是与侧边栏布局共用的个人菜单（个人资料与安全 + 退出登录，account-menu.tsx） */
export function TopbarLayout({ page }: { page: WorkspacePage }) {
  const extraItems = resolveAppNav({
    role: page.role,
    readOnly: page.readOnly,
    isPersonal: page.workspace.isPersonal,
  })
    .flatMap((group) => group.items)
    .filter((item) => !(TEMPLATE_NAV_IDS as readonly string[]).includes(item.id))
  const topbarItems = extraItems
    .flatMap((item) => (item.topbarOrder === undefined ? [] : [{ item, order: item.topbarOrder }]))
    .sort((a, b) => a.order - b.order)
  return (
    <div className="mx-auto grid max-w-4xl gap-8 p-6">
      <header className="grid min-w-0 gap-4">
        {/* 空间名可收缩截断（长且不含空格的团队名在 390px 下也不把右侧按钮挤出屏幕）；
            退出失败的提示换到下一行，不占按钮的横向空间 */}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {/* 一页只有一个 h1（页面自己的标题），空间名只是普通文字 */}
          <p
            data-testid="workspace-name"
            title={page.workspace.name}
            className="min-w-0 flex-1 truncate font-semibold text-title"
          >
            {page.workspace.name}
          </p>
          <NotificationBell />
          <AccountMenu
            user={page.user}
            side="bottom"
            align="end"
            errorClassName="basis-full text-right"
            renderTrigger={({ label, initial }) => (
              <Button
                variant="ghost"
                size="icon"
                aria-label={label}
                className="shrink-0 rounded-full"
              >
                <span className="flex size-7 items-center justify-center rounded-full bg-active font-semibold text-caption">
                  {initial}
                </span>
              </Button>
            )}
          />
        </div>
        <p>{page.workspace.isPersonal ? m.app_personal_workspace() : m.app_team_workspace()}</p>
        <p>{m.app_role({ role: workspaceRoleLabel(page.role) })}</p>
        <p data-testid="current-user" className="break-all">
          {page.user.name} ({page.user.email})
        </p>
        {page.readOnly ? <p role="status">{m.app_readonly()}</p> : null}
        <DailyCreditsNotice result={page.dailyCredits} />
        <WorkspaceSwitcher page={page} />
        <nav className="flex flex-wrap gap-4">
          {templateConfig.billing.enabled &&
          templateConfig.features.publicApi &&
          (page.role === 'owner' || page.role === 'admin') ? (
            <Link
              to="/app/$slug/api-keys"
              search={{ page: 0 }}
              params={{ slug: page.workspace.slug }}
              className="underline"
            >
              API Keys
            </Link>
          ) : null}
          {aiTextEnabled() && (
            <Link to="/app/$slug/chat" params={{ slug: page.workspace.slug }} className="underline">
              {m.app_chat()}
            </Link>
          )}
          {topbarItems.map(({ item }) => navLink(item, page.workspace.slug))}
          <Link
            to="/app/$slug/settings"
            params={{ slug: page.workspace.slug }}
            className="underline"
          >
            {m.app_workspace_settings()}
          </Link>
          {templateConfig.billing.enabled && (
            <Link
              to="/app/$slug/billing"
              params={{ slug: page.workspace.slug }}
              className="underline"
            >
              {m.app_billing()}
            </Link>
          )}
          {templateConfig.credits.enabled && (
            <Link
              to="/app/$slug/usage"
              params={{ slug: page.workspace.slug }}
              className="underline"
            >
              {m.app_usage()}
            </Link>
          )}
          {extraItems
            .filter((item) => item.topbarOrder === undefined)
            .map((item) => navLink(item, page.workspace.slug))}
        </nav>
      </header>
      {/* min-w-0：网格子项默认不收窄，否则对话页这类单行截断的长标题会撑出横向滚动 */}
      <main className="min-w-0">
        <Outlet />
      </main>
    </div>
  )
}
