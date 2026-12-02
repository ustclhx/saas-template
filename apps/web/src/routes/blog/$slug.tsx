import { createFileRoute } from '@tanstack/react-router'
import { formatDate, TagLinks } from '../../features/marketing/blog/post-list.tsx'
import { getBlogPost } from '../../features/marketing/content.functions.ts'
import { MarketingShell } from '../../features/marketing/marketing-shell.tsx'
import { PageBreadcrumb, PageLinkSections } from '../../features/marketing/page-links.tsx'
import { RichContent } from '../../features/marketing/rich-content.tsx'
import { originFromMatches, pageHead } from '../../features/seo/metadata.ts'
import { articleData, breadcrumbListData } from '../../features/seo/structured-data.ts'
import { m } from '../../paraglide/messages.js'
import { getLocale } from '../../paraglide/runtime.js'

export const Route = createFileRoute('/blog/$slug')({
  loader: ({ params }) => getBlogPost({ data: { locale: getLocale(), slug: params.slug } }),
  head: ({ loaderData, params, matches }) => {
    if (!loaderData) return {}
    const page = {
      path: `/blog/${encodeURIComponent(params.slug)}`,
      locale: getLocale(),
      title: loaderData.title,
      description: loaderData.summary,
      cover: loaderData.cover,
      date: loaderData.date,
      // 缺少译文时 loaderData 是默认语言条目：canonical 指向原语言，hreflang 只列真实译文
      sourceLocale: loaderData.locale,
    }
    const appUrl = originFromMatches(matches)
    return pageHead(
      page,
      appUrl,
      [
        articleData(page, appUrl),
        breadcrumbListData(loaderData.links.breadcrumb, loaderData.title, appUrl, page.locale),
      ],
      loaderData.translations,
    )
  },
  component: BlogPostPage,
})

function BlogPostPage() {
  const post = Route.useLoaderData()
  return (
    <MarketingShell>
      <article lang={post.locale} className="mx-auto grid max-w-3xl gap-6 px-4 pt-12 pb-16 md:px-8">
        <PageBreadcrumb trail={post.links.breadcrumb} current={post.title} />
        <header className="grid gap-3">
          <p className="text-muted-foreground text-body">
            <time dateTime={post.date}>{formatDate(post.date, getLocale())}</time>
            {post.draft && ` · ${m.marketing_blog_draft()}`}
          </p>
          <h1 className="font-bold text-display tracking-tight">{post.title}</h1>
          <p className="text-title text-muted-foreground">{post.summary}</p>
          <TagLinks tags={post.tags} />
        </header>
        {post.cover && <img src={post.cover} alt="" className="w-full rounded-xl border" />}
        <RichContent html={post.html} />
        <PageLinkSections links={post.links} />
      </article>
    </MarketingShell>
  )
}
