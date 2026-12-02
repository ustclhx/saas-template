import { cn } from '@saas/ui'

/**
 * 构建期由 MDX 渲染出的 HTML（content-collections.ts）。内容来自仓库文件，不含用户输入。
 * 排版样式只用主题变量对应的类名，深浅色自动适配。
 */
const prose = [
  // 正文常作为 grid 子项放进文档页与博客/指南的 article：grid 子项默认最小宽度为内容最小宽度，
  // 最长的代码行会把整列撑出页面。min-w-0 让正文随列宽收缩，代码块在自己的盒子里横向滚动；
  // wrap-break-word 让长链接与行内代码在正文中换行，不把页面撑宽。
  'min-w-0 wrap-break-word text-title leading-7',
  '[&_h2]:mt-12 [&_h2]:mb-3 [&_h2]:font-semibold [&_h2]:text-heading',
  '[&_h3]:mt-8 [&_h3]:mb-2 [&_h3]:font-semibold [&_h3]:text-title',
  '[&_p]:my-4 [&_ul]:my-4 [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:my-4 [&_ol]:list-decimal [&_ol]:pl-6',
  '[&_li]:my-1 [&_a]:underline [&_a]:underline-offset-4 [&_strong]:font-semibold',
  '[&_blockquote]:border-l-2 [&_blockquote]:pl-4 [&_blockquote]:text-muted-foreground',
  '[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-body',
  '[&_pre]:my-4 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-4',
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0',
].join(' ')

export function RichContent({ html, className }: { html: string; className?: string }) {
  // biome-ignore lint/security/noDangerouslySetInnerHtml: 构建期由仓库中的 MDX 文件渲染
  return <div className={cn(prose, className)} dangerouslySetInnerHTML={{ __html: html }} />
}
