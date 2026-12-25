---
version: <待定>
previous: <待定>
date: <YYYY-MM-DD>
breaking: true
---

<!--
升级说明草稿（add-front-worker）。版本号、previous 与日期由协调者发版时确定，并入 docs/upgrades/<version>.md。
各任务完成后在这里补自己的部分；目前只有任务 1.5（定价页预渲染），其余部分由任务 4.1 补全。
-->

## 概要

**定价页改为预渲染**（任务 1.5）

`/pricing` 与各语言定价页在构建时生成静态 HTML，打开时不再等服务端读目录。静态页只有标题、说明、加载骨架和常见问题；
页面脚本就绪后立即读取真实目录，再显示金额。加载骨架改为与真实内容同一套布局，价格出来时页面不跳动，读取失败时骨架留在原位、提示显示在上面。失败提示、积分包分组说明的文字有调整，新增无脚本提示与读屏播报。自托管显示相同的内容，但与首页等其他预渲染页一样，
目前仍由服务端逐次渲染，没有直接返回静态文件，所以打开速度没有静态文件带来的提升。

- 静态 HTML 不含金额、可买状态和套餐报价。构建时不读目录，连着有数据的数据库也一样。新增构建检查
  `apps/web/scripts/check-pricing-html.mjs`，发现金额、目录数据或报价就构建失败。
- 打开页面后的第一次读取可以触发目录的后台刷新，取代原来由服务端打开页面触发的那一次；之后的快速重读仍只查缓存。
- 套餐报价的结构化数据改由页面在读到真实目录后写入，面包屑仍在 HTML 里。
- 只有构建快照时，公开定价接口不再下发快照里的示例套餐与金额，`plans` 与 `prices` 为空，仍带 `snapshot: true`。
- 目录到达前的标题按新增的项目自有文件 `pricing-kind.project.ts` 显示。

**待主人决定（正式站试点前）：定价页对搜索引擎的变化。** 预渲染后，页面 HTML 不再直接带金额和套餐报价，要执行脚本才看得到：
能执行脚本的搜索引擎可以读到，但官方提醒由脚本生成的商品数据会让购物类抓取变慢、变不稳
（[说明](https://developers.google.com/search/docs/appearance/structured-data/generate-structured-data-with-javascript)，2026-12-24 核对）；
不执行脚本的抓取者看不到金额。这项取舍尚未确定，本节在决定后定稿。不接受的站按下面第 3 条保持动态。

## 必须执行的动作

1. 在 `apps/web/src/features/marketing/pricing-kind.project.ts` 写明本项目的套餐类型：`both`（订阅与积分包都有，默认）、
   `subscriptions`（只有订阅）或 `packs`（只有积分包）。写错时标题会在金额出现时变一次，服务端日志有 `pricing.kind_mismatch`。
2. 改过定价页的项目，确认页面在 `snapshot: true` 时显示加载态、不显示金额，并用
   `features/marketing/pricing-loader.isomorphic.ts` 的 `loadPricing` 取数；目录区用 `pricing-page.tsx` 的 `PricingBody` 标出状态，构建检查据此确认是加载态；页面另外读取的项目数据同样按未确认处理，打开后再读。
   `pricingKind` 移到 `features/marketing/pricing-data.ts`，参数由分组改为套餐列表，目录为空时返回 `undefined`。
3. 定价页还没有加载态，或不接受上面的搜索变化的项目，从 `apps/web/src/features/marketing/prerender.ts` 的
   `PRERENDERED_PREFIXES` 去掉 `/pricing`：页面保持动态，金额仍随 HTML 返回，构建检查只确认没有生成静态定价页。
   **同一地址按域名显示不同套餐、还没有按域名各生成一份的多站点项目，先这样做**，否则各域名会共用一份静态页。
   已经按站点分目录生成的，或定价页用自有路径的，把全部路径写进 `apps/web/src/features/marketing/pricing-pages.project.ts`，
   少生成一份或多出一份都会构建失败。
   只列一部分时，没列的定价页保持动态，金额仍随 HTML 返回。
4. 自己写的检查或测试若从 `/pricing` 的 HTML 里读金额或套餐报价，改为等页面读到目录后再读。
   `/pricing` 的套餐报价不再输出页面上看不到的价格（例如同套餐另一个渠道的不同金额）。
   调用 `isPrerenderedPath`、`prerenderEntryPages` 的代码要多传一个模板配置参数。
