---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

页面标题已经够长时不再加「 | 站名」。新增 `apps/web/src/features/seo/page-title.ts`：`withBrand(title, brand)` 在「标题 | 站名」的显示宽度（中文、日文、韩文和全角字符一个算两个，按字形簇计）不超过 60 时加站名，否则只用标题；`displayWidth` 与总控台体检同一口径。`pageHead`、分享页 `s/$type/$token` 和 Studio 作品集页的标题都改用它，og:title、twitter:title 随之一致。

## 必须执行的动作

1. 项目自己拼「标题 | 站名」的地方改用 `withBrand`（例如多站点项目按站点取品牌名的标题函数），让各站标题规则一致。没有自己拼标题的项目不用做。

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

打开一个标题很长的页面（如超过 50 个英文字符或 25 个汉字），页面标题不再带「 | 站名」；短标题照常带站名。

## 回滚

把三处调用改回 `${title} | ${templateConfig.app.name}` 即可。

## 已知问题

无
