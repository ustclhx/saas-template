// 长文（博客、指南、文档、法律页）只开启 GFM 表格语法：不用 remark-gfm，是因为它会一并打开删除线、
// 任务列表、自动链接与脚注，这些语法没有需求，也会让现有内容里的 `~`、裸网址等字符改变渲染结果。
// 表格节点由 MDX 内置的 mdast-util-to-hast 转成 <table>，不经原始 HTML。
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { gfmTable } from 'micromark-extension-gfm-table'

type ProcessorData = {
  micromarkExtensions?: unknown[]
  fromMarkdownExtensions?: unknown[]
}

/** remark 插件：向解析器注册 GFM 表格的 micromark 语法与 mdast 构造（写法同 remark-gfm） */
export function remarkGfmTable(this: { data(): ProcessorData }) {
  const data = this.data()
  data.micromarkExtensions ??= []
  data.micromarkExtensions.push(gfmTable())
  data.fromMarkdownExtensions ??= []
  data.fromMarkdownExtensions.push(gfmTableFromMarkdown())
}
