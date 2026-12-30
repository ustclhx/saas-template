import {
  Alert,
  AlertDescription,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  cn,
  Separator,
  touchHitYClass,
} from '@saas/ui'
import { Link, useLocation } from '@tanstack/react-router'
import { type ReactNode, useEffect, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { templateConfig } from '../../server/template-config.ts'
import { LanguageControls } from '../i18n/language-controls.tsx'
import { ThemeToggle } from '../theme/theme-toggle.tsx'
import { languageQuery } from './language-query.ts'

/** 不导入 LOCAL_DEMO、说明也不抽成共用组件：打包器分块前只按本文件的常量删代码，抽出去会在正式产物里留下文件。标记供 scripts/check-demo-artifact.mjs 识别 */
const demo = typeof __LOCAL_DEMO__ === 'string'

/** 认证页面的公共外框：应用名 + 居中卡片（标题 / 说明 / 内容 / 页脚链接） */
export function AuthLayout({
  title,
  description,
  footer,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  footer?: ReactNode
  children: ReactNode
}) {
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => setHydrated(true), [])
  const search = useLocation({ select: (location) => location.searchStr })
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-6 bg-muted/40 px-4 py-8">
      {/* 应用名取模板配置，作为回到首页的出口；不是标题，页面只保留卡片内一个 h1 */}
      <Link
        to="/"
        className="rounded-sm font-semibold text-foreground text-title tracking-tight outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        {templateConfig.app.name}
      </Link>
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <CardTitle className="text-heading-lg tracking-tight">
            <h1>{title}</h1>
          </CardTitle>
          {description ? <CardDescription>{description}</CardDescription> : null}
        </CardHeader>
        <CardContent className={demo ? 'grid gap-4' : undefined}>
          {demo && (
            <Alert data-local-demo="saas-local-demo-artifact">
              <AlertDescription>{m.common_local_demo_notice()}</AlertDescription>
            </Alert>
          )}
          {/* SSR controls stay disabled until event handlers are attached. */}
          <fieldset disabled={demo || !hydrated} className="grid min-w-0 gap-4">
            {children}
          </fieldset>
        </CardContent>
        {footer ? (
          <CardFooter className="flex-wrap justify-center border-t pt-6 text-center text-muted-foreground text-body">
            {footer}
          </CardFooter>
        ) : null}
      </Card>
      {/* 控件随卡片排版，窄屏和较矮视口下都不会遮挡页脚链接。 */}
      <footer className="flex w-full max-w-sm flex-wrap items-center justify-between gap-3">
        {templateConfig.i18n.enabled && (
          <LanguageControls
            placement="bare"
            className="rounded-md bg-background px-3 py-1.5 shadow-xs"
            query={(locale) => languageQuery(search, locale)}
          />
        )}
        <ThemeToggle className="ml-auto" />
      </footer>
    </main>
  )
}

/** 带文字的横向分隔线（如 OAuth 按钮与邮箱表单之间） */
export function AuthDivider({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 text-muted-foreground text-caption">
      <Separator className="flex-1" />
      <span className="shrink-0">{children}</span>
      <Separator className="flex-1" />
    </div>
  )
}

/** 页脚等处的文字链接统一样式 */
// 触屏上点击区域纵向扩到 44、横向不扩（设计师 2026-12-02，add-ui-touch-targets 5.8）；定位只在触屏上加，鼠标设备不变
export const authLinkClassName = cn(
  'font-medium text-foreground underline-offset-4 hover:underline focus-visible:underline pointer-coarse:relative',
  touchHitYClass,
)

/** 表单级错误提示（接口错误按错误码给出的文案） */
export function FormAlert({ message }: { message: string | null }) {
  if (!message) return null
  return (
    <Alert variant="destructive">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

/** 成功 / 状态提示 */
export function StatusAlert({ children }: { children: ReactNode }) {
  return (
    <Alert variant="success">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  )
}
