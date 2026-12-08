---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

页面标题已经够长时不再加「 | 站名」。新增 `apps/web/src/features/seo/page-title.ts`：`withBrand(title, brand, { separator })` 在「标题 + 分隔符 + 站名」的显示宽度（中文、日文、韩文和全角字符一个算两个，按字形簇计，连续空白算一个）不超过 60 时加站名，否则只用标题；`fitsWithBrand(fullTitle)` 判断一个已拼好的完整标题放不放得下；计宽口径与总控台体检一致。分享页的网页标题、og:title、twitter:title 用同一结果。项目自己拼标题的地方需要改代码，因此标为不兼容。`pageHead`、分享页 `s/$type/$token` 和 Studio 作品集页的标题都改用它，og:title、twitter:title 随之一致。

## 必须执行的动作

1. 项目自己拼「标题 + 分隔符 + 站名」的地方（例如多站点项目按站点和语言取品牌名、用全角分隔符的标题函数）：保留自己的分隔符、品牌和去重逻辑，按自己的方式先拼出完整标题，再用 `fitsWithBrand(完整标题)` 判断；放不下时只用页面标题。同步更新项目里断言完整长标题的测试。没有自己拼标题的项目不用做。

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

打开一个「标题 | 站名」整体超过 60 个显示宽度的页面（例如站名 MyApp 时，标题超过 52 个英文字符或 26 个汉字），网页标题和分享标题都不再带站名；短标题照常带站名。

## 回滚

把三处调用改回 `${title} | ${templateConfig.app.name}`，分享页的 og:title、twitter:title 改回原题，e2e `seo.spec.ts` 改回断言每页都带站名。

## 已知问题

无
