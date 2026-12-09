---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（站点地图按内容真实更新日期输出 lastmod）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。没有必须执行的动作，breaking 为 false。
-->

## 概要

PATCH，兼容。站点地图的每个内容页现在带 `<lastmod>`，取内容文件 frontmatter 的真实更新日期：

- 法律页、答案页：`updatedAt`（本来就是必填）；
- 博客：新增可选 `updatedAt`，未写时取发布日期 `date`（发布后未改过）；
- 文档：新增可选 `updatedAt`，未写时不输出。

静态页、列表页、标签页与分页没有内容文件，不输出 lastmod，也不用构建时间顶替（否则每次发版所有页面都会显示「改过」）。
配合生产发版只向 IndexNow 提交新增和 lastmod 变化的网址：已有网址只有部署前后都有日期、且日期（按实际时刻）变了才会提交。因此首次启用 lastmod、已有文档第一次填 `updatedAt`、或回滚后日期消失，都不算改动，不会提交；之后再改正文并更新 `updatedAt` 才会提交。
`SeoPage` 新增可选字段 `lastmod`，项目在 `pages.project.ts` 注册的页面可自行设置（同样只填真实更新日期）。

没有数据库迁移，没有新增密钥、环境变量或部署绑定。

## 必须执行的动作

无

## 配置变更

无。今后改了博客或文档正文，在 frontmatter 写上或更新 `updatedAt`（ISO 日期）；只改错别字、样式不必更新。
自己给站点地图加过 lastmod 的项目（如按内容 `updated` 字段），同步时保留项目字段的取值，改用模板的 `SeoPage.lastmod` 与站点地图输出，删除重复实现。

## 数据库变更

无

## 部署顺序

无

## 验证

1. 打开生产 `/sitemap.xml`（各语言页面都在这一张里）：法律页、答案页、博客文章的 `<url>` 带 `<lastmod>`，写了 `updatedAt` 的文档也带、没写的文档不带；首页、列表页、标签页没有。
2. 挑一篇站点地图里已带 `<lastmod>` 的博客文章（模板默认不开文档，用博客验证），把它 frontmatter 的 `updatedAt` 改成与当前 `<lastmod>` 不同的日期（没写过 `updatedAt` 的，填一个不同于 `date` 的日期）后发版，IndexNow 提交步骤日志显示 `1 updated`。

## 回滚

回退代码即可。

## 已知问题

无
