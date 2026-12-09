import { UiRoot } from '@saas/ui'
import { fontPreloads } from '@saas/ui/fonts'
import { HeadContent, Scripts } from '@tanstack/react-router'
import { type ReactNode, useEffect } from 'react'
import { preload } from 'react-dom'
import { getLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { textDirection } from '../i18n/direction.ts'
import { projectFontPreloads } from './fonts.project.ts'
import { ThemeToggle } from './theme-toggle.tsx'

declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    /**
     * false：本页不显示根布局的浮动语言 / 主题控件与手机端页末设置行（#373）。
     * 用于贴底输入区等占满视口底部的页面（如对话页），或页面自己提供了这些控件。
     */
    floatingControls?: boolean
  }
}

/**
 * 根布局的 HTML 外壳：从路由文件中拆出，便于单测服务端输出。
 * 主题类名由 <head> 内联脚本在水合前写到 <html> 上，与服务端输出不一致属预期；
 * 主题预设在服务端直接写入 data-preset，不依赖客户端脚本，首屏即为最终配色。
 */
export function RootDocument({
  children,
  floatingControls,
  htmlAttributes,
  lang,
}: Readonly<{
  children: ReactNode
  floatingControls: boolean
  htmlAttributes?: Record<string, string>
  /** 页面语言与站点语言不同时传入：后台页面用后台语言（features/i18n/document-lang.isomorphic.ts） */
  lang?: string | undefined
}>) {
  // 字体预加载（默认自托管 Inter 的拉丁子集，项目在 fonts.project.ts 替换或清空）：经 React 的资源提示输出，
  // React 把字体预加载排在样式表之前，浏览器尽早下载，缩短字体替换造成的版面跳动（写在 head links 里会被排到样式表之后）
  for (const font of projectFontPreloads(fontPreloads)) {
    preload(font.href, { as: 'font', type: font.type, crossOrigin: 'anonymous' })
  }
  // 水合完成标记：根组件的 effect 在整棵树水合提交后运行。e2e 的 hydrated() 等它再断言水合后才出现的
  // 状态（dev 服务器在 CI 上水合需 4–6 秒，超过默认 5 秒断言超时，#391）；样式与业务不读取它
  useEffect(() => {
    document.documentElement.dataset.hydrated = ''
  }, [])
  const locale = lang ?? getLocale()
  return (
    // lang 与 dir 跟随页面语言（multilingual-seo 决策 5）；dir 写在扩展属性之前，项目扩展
    // （html-attributes.ts）仍可按约定覆盖，lang 写在之后，不可覆盖
    <html
      dir={textDirection(locale)}
      {...htmlAttributes}
      lang={locale}
      data-preset={templateConfig.ui.preset}
      suppressHydrationWarning
    >
      <head>
        <HeadContent />
      </head>
      {/* 浮动控件存在时声明在 body 上：md 及以上 --floating-controls-offset 让右下的其他悬浮按钮
          （SubjectChat 触发器）叠在主题切换上方（app.css） */}
      <body data-floating-controls={floatingControls ? '' : undefined}>
        <UiRoot shape={templateConfig.ui.shape} density={templateConfig.ui.density}>
          {children}
          {floatingControls && (
            <ThemeToggle className="fixed right-4 bottom-4 z-(--z-sticky) max-md:hidden print:hidden" />
          )}
        </UiRoot>
        <Scripts />
      </body>
    </html>
  )
}
