import { ThemeToggle as BaseThemeToggle, type ThemeToggleProps } from '@saas/ui'
import { m } from '../../paraglide/messages.js'

/**
 * 带当前语言文案的主题切换（浅色 / 深色 / 跟随系统）。后台传入后台文案（labels），与站点共用这一个模块：
 * 后台另引 @saas/ui 的组件会让打包把它拆成单独的分包，首页脚本随之变大。
 */
export function ThemeToggle({
  className,
  labels,
}: {
  className?: string
  labels?: ThemeToggleProps['labels']
}) {
  return (
    <BaseThemeToggle
      className={className}
      labels={
        labels ?? {
          group: m.theme_toggle_label(),
          light: m.theme_light(),
          dark: m.theme_dark(),
          system: m.theme_system(),
        }
      }
    />
  )
}
