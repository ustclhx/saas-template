---
name: new-static-page
description: 在本模板新增或修改公开静态页、法律页、博客与文档内容，联动语言、SEO 和预渲染；适用于无需登录或业务写入的页面。
---

# 新增静态页

从含 `package.json` 与 `template.config.ts` 的项目根执行命令。下列路径均相对项目根；生成后的项目包 scope 可能改变，执行包命令前从 `apps/web/package.json` 读取真实包名，将示例的 `@saas/web` 替换。先读 `AGENTS.md`、`docs/02-project-structure.md`、`apps/web/src/features/seo/README.md` 、`docs/seo-internal-linking.md`（站内链接规范）和 `docs/multilingual-seo.md`（多语言 SEO 规范：各语言单独写 TDK 与 slug，项目页面的本地化 slug 用 `SeoPage.alternates`）。

## 1. 检查设计稿，确定内容入口

先过设计稿关卡：

1. 判断是否需要设计稿：新增独立页面、新营销区块或改变现有版式需要；在已有集合（legal、blog、docs、guides）中新增或修改文章、文案、小样式与缺陷修复免。唯一标准见 `docs/design-system.md` §8.1，拿不准时向设计师或使用者确认。
2. 需要时查原型索引（衍生项目 `docs/design/prototypes/README.md`，模板 `docs/design-system/prototypes/README.md`）。
   按 `docs/design-system.md` §8.2 核对本页面的索引行、画板源码与同名 PNG。仅 Artifact 导出适用两个导出入口都失败时的 `PNG.md` 未导出记录（本地样张没有导出失败的豁免），存量豁免按该节执行。
   ```sh
   INDEX=$(test -f .template-base.json && echo docs/design/prototypes/README.md || echo docs/design-system/prototypes/README.md)
   grep -n '<页面或路由>' "$INDEX"
   ```
3. 不通过时转入 `ui-design` 技能；在此之前不创建路由或组件文件。出稿资格按 `docs/design-system.md` §8.2 判定：承担设计师职责的 agent 可按 §8.2 出稿（含本地样张）；不承担设计师职责的 agent 不自行出稿，转交设计师出稿，项目没有设计师时停止并报告。

确认用户给出的 URL、集合、slug、启用语言、标题/描述、正文和上线时间。检查 `template.config.ts` 的 `marketing.enabled`、`i18n.enabled`、`i18n.locales`、默认语言，以及博客/文档功能开关。

- 法律、博客、文档优先增加 `apps/web/content/<集合>/<locale>/<slug>.mdx`；集合目录是 `legal`、`blog`、`docs`。语言和 slug 从路径解析，不写重复 frontmatter 字段。
- 法律页由 `apps/web/src/routes/legal/$slug.tsx` 自动承接；博客和文档也已有动态路由。已有集合新增内容无需逐页创建 TSX 路由。
- 独立页面才在 `apps/web/src/routes/` 添加文件路由，参考法律页的 `MarketingShell`、`loader`、`head`。登录后页面使用 `new-page` 技能。

完成标准：确定一个现有内容集合或一个确需新增的路由；明确哪些启用语言提供译文；缺译文的语言默认不发布，项目设置 `i18n.untranslated: 'fallback'` 时才回退。

## 2. 写内容与文案

以 `apps/web/content-collections.ts` 的实际 Zod schema 为准：

| 集合 | frontmatter |
|---|---|
| legal | `title`、`description`、`updatedAt`（ISO 日期） |
| blog | `title`、`summary`、`date`；可选 `updatedAt`、`cover`、`tags`、`draft` |
| 各集合通用 | 可选内链字段 `parent`（默认集合列表页）、`anchor_short`、`related`（不带语言前缀的站内地址） |
| docs | `title`、`description`、`section`；可选 `order`、`requires: publicApi`、`updatedAt` |

`updatedAt` 填正文最后一次实质修改的日期，站点地图按它输出 lastmod（博客未写时取 `date`，文档未写时不输出）；只改错别字、样式不必更新。改了正文要同步更新它，生产发版只向 IndexNow 提交新增和 lastmod 变化或新填的网址。

可从 `apps/web/content/legal/en/privacy.mdx` 复制结构；法律与文档可复用 `{{appName}}`、`{{appUrl}}`、`{{supportEmail}}`、`{{refundWindowDays}}` 占位符。保留用户提供的条款与授权范围，法律内容审核和发布仍由用户决定。

MDX 在 Node 构建期渲染 HTML，Worker 页面读取静态结果。正文仅接受可信仓库作者内容；不要把用户提交的 MDX 或 HTML直接交给此链路。博客草稿生产构建排除，未来日期到期前不可见；到期后需要重新构建才能更新预渲染、地图和图片。

正文怎么写（首句给结论、数字加场景、来源链接紧跟主张、不写自排第一的榜单）按 `docs/runbooks/launch-gate.md` §2「内容怎么写，AI 才会引用」。

UI 文案写入 `apps/web/messages/<locale>/<feature>.json`，沿用现有键名和 `m` 调用。单语言只要求默认语言；多语言覆盖启用语言。`apps/web/src/features/marketing/content.ts` 按 `i18n.untranslated` 处理缺译文（默认 `'hide'` 不发布、404；`'fallback'` 回退到默认语言），沿用它而非自建回退。内容目录中的占位路径是约定，创建实际文件时替换集合、语言与 slug。

完成标准：frontmatter 满足现有 schema，文案没有硬编码到共享页面，译文或回退策略可逐项核验。

## 3. 联动 SEO、发现与裁剪

内容动态路由沿用 `apps/web/src/features/seo/metadata.ts` 的 `pageHead` 和 `originFromMatches`，得到标题、描述、canonical、hreflang、OG/Twitter。独立路由也使用此入口，避免重复写元标签。

`apps/web/src/features/seo/pages.ts` 的 `publicPages` 是 sitemap 与 OG 的共同清单：现有集合自动收录；新增独立页面须在清单及 `metadata.ts` 的 `staticPage` 中补齐语言元数据。核对 `apps/web/src/routes/sitemap[.]xml.ts` 与 `apps/web/scripts/og-images.ts`（版式为 `apps/web/src/features/share-cards/layout.tsx` 的 `defaultShareCardLayout`），地图和图片不能出现草稿、未来内容或关闭功能的路由。新语言的标题/描述也应补入元数据，当前 `staticPage` 内置文案只区分 zh 与其他语言。

答案优先指南页放在 `apps/web/content/guides/<locale>/<slug>.mdx`（需 `features.guides`），frontmatter 必填 `title`、`answer_summary`、`faq[]`、`kind`、`updatedAt`，FAQ JSON-LD 自动生成，见 `docs/analytics.md` §6。

`apps/web/src/features/marketing/prerender.ts` 默认预渲染首页、`/blog`、`/legal`、`/docs`、`/guides`；其他页面根据需求加入匹配范围并提供可爬取链接，入口为各语言首页与登录类页面（登录、注册、忘记密码，只在 Cloudflare 构建里生成，清单在 `features/auth/auth-pages.project.ts`）。`/pricing` 不预渲染：价格由服务端随 HTML 返回，不执行脚本的爬虫也要看得到。`seo.linking.sites` 里有站点按自己的域名使用另一种默认语言时，定价页与登录类页面没写清单就保持动态。`/pricing` 的静态 HTML 只有加载态，打开后才读目录；不得把金额、可买状态或套餐报价写进静态 HTML（`apps/web/scripts/check-pricing-html.mjs` 在构建后检查）。

新增营销路由时同步检查 `apps/web/src/router.tsx` 的营销关闭裁剪规则，以及 `apps/web/vite.config.ts` 的预渲染配置。关闭营销时页面、地图、预渲染都应按现有开关消失；公开页读取失败时维持降级，数据库不可达不应阻止静态构建。导航入口放到现有营销布局的适当位置，使新页可被发现。

站内链接按 `docs/seo-internal-linking.md`：新页面在清单中声明 `titleMain` 与 `parent`（项目自有页面写在 `apps/web/src/features/seo/pages.project.ts`），独立路由接入面包屑、BreadcrumbList 与内链区块（`apps/web/src/features/marketing/page-links.tsx`）；锚文本取目标主词，不写「了解更多」等禁用词，转化按钮标 `data-link-zone="action"`。

完成标准：路由 head、公开清单、可爬取链接、预渲染和功能关闭行为一致；链接图检查无失败项。

## 4. 验证与交付

```sh
pnpm check
pnpm --filter @saas/web typecheck
pnpm --filter @saas/web test --project unit src/features/marketing/content.test.ts src/features/marketing/prerender.test.ts src/features/seo
APP_URL=https://example.com pnpm --filter @saas/web build
pnpm --filter @saas/web check:links
git diff --check
```

构建地址换成用户的目标公开域名。直接调用 web 包构建可将 `APP_URL` 送入 Vite；预渲染地址构建时固化，部署域名变化需重建。Node 目标沿用 `apps/web/package.json` 的 `build:node` 和现有 Node 构建入口，不把 Worker 产物当作 Node 产物。

类型检查/构建生成 `apps/web/src/routeTree.gen.ts`、`apps/web/src/paraglide/`、`apps/web/.content-collections/generated/`；均按仓库忽略规则处理，不手工编辑生成文件。仅对新增分支或真实回归扩展现有测试。通过本地 dev/preview 检查目标 URL、启用语言、缺译文回退、canonical/hreflang、地图条目和 OG 图片；构建输出中的页面 HTML 应含正文且不依赖数据库。只停止自己启动的进程。

交付修改文件、真实执行的命令/结果、内容与语言检查结果，以及尚未完成的发布或法律审核。没有部署就只声明本地验证。

## 常见故障

- 内容缺失：检查路径、schema、集合开关、草稿/日期及构建是否重新执行；`CONTENT_DRAFTS=1` 只用于明确的草稿预览。
- 路由或文案类型缺失：运行 web 的 typecheck，它包含路由、文案和内容生成；修正源文件后重跑，不修生成文件。
- 链接图检查报孤岛或缺 parent：补 `parent`／hub 链接或 `pages.project.ts` 声明，见 `docs/seo-internal-linking.md` §5。
- 新页有 HTML 但无地图/OG：核对 `publicPages` 与新页链接；有错误域名则核对构建时 `APP_URL` 并重建。
- 关闭营销仍能访问：补齐 `router.tsx` 裁剪及公开清单/预渲染开关，再按关闭配置验证。
