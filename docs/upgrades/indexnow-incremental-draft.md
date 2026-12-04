---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（生产发版只向 IndexNow 提交新增和改过的网址）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。没有必须执行的动作，breaking 为 false。
-->

## 概要

PATCH，兼容。生产发布原来每次都把站点地图里的全部网址提交给 IndexNow，搜索引擎因此收到远超网址总数的重复提交，
衍生项目出现过被必应限流收录。IndexNow 要求只提交新增、更新或删除的网址（[FAQ](https://www.indexnow.org/faq)，2026-12-04 核对）。本版起：

1. 生产部署前记下线上站点地图的地址与 lastmod（`submit-indexnow.mjs snapshot`），部署并通过只读冒烟后读取新站点地图对比（`changed`），
   只提交新增的地址和 lastmod 变了的地址。
2. 候选并发打开确认可索引：非 200、响应头 `X-Robots-Tag` 或 meta robots 含 noindex 的不提交（按 HTML 属性语法解析 meta）。
3. 每站最多 50 个，超出只提交前 50 个并在日志告警；日志写明提交了几个（新增几个、改动几个）和提交的地址。
4. 部署前快照和部署后的站点地图都经同一个完整性校验（根与本站子地图都要 HTTP 200、按 XML 语法严格校验、子地图非空、每条有本站网址、lastmod 是真实日历日期、子地图清单前后一致）；任一侧不完整或读取失败，该站本次提交 0 个并在日志写明原因，不退回全量。新增或下线语言子地图的那一版因此整站不提交，下一版恢复。
5. 每站读图、逐页确认和发送共用 90 秒时限，两个工作流步骤另有 5 分钟兜底时限；未配置 `INDEXNOW_KEY` 时跳过；失败只告警，两个步骤都不挡发版。
6. 全量提交改为 `submit-indexnow.mjs full <站点地址>`，只用于新站上线当天补交一次（`pnpm growth:provision --only indexnow` 仍走全量）。

衍生项目同步后自动生效，没有数据库迁移，没有新增密钥、环境变量或部署绑定。

## 必须执行的动作

无

## 配置变更

无。手动运行过 `node scripts/production/submit-indexnow.mjs <站点地址>` 的，改用 `full <站点地址>`；自己改过
`deploy-production.yml` 中 IndexNow 步骤的项目（如多站点分别提交），同步时保留每个站点地址，改为 `snapshot` / `changed` 两步。

## 数据库变更

无

## 部署顺序

无

## 验证

1. 下一次生产发布的 `Snapshot sitemap for IndexNow` 步骤日志有 `indexnow: <域名> snapshot N URLs`。
2. `Submit new and updated URLs to IndexNow` 步骤日志有一行 `indexnow: <域名> result: submitted N URLs (a new, b updated; …)`；只修代码、页面没变的发版应为 0。

## 回滚

回退代码即可。

## 已知问题

- 格式完全合法、状态 200 但少了条目的站点地图，无法从地图本身识别（模板没有发布版本对应的条目清单），会被当作完整的；这种情况靠每站 50 个上限兜底，最多误交 50 个已有网址。
- 模板自带的站点地图目前不输出 lastmod，所以只能识别新增网址；已有页面改了内容不会自动提交，需要时可按 IndexNow 文档手动提交单个网址。自己在站点地图里输出了 lastmod 的项目（如按内容更新时间），改动的页面也会被识别。
- 站点地图的 lastmod 如果按构建时间生成，每次发版都会全部变化，提交会被 50 个上限截断并告警；这种情况应改为按内容更新时间生成 lastmod。
