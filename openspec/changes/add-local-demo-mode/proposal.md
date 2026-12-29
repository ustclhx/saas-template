# Proposal

## Why

新站在接支付、建数据库之前有两件事做不了：

- 访客、搜索引擎和 AI 助手看不到打算怎么收费。关闭计费时定价页直接 404，上线检查要求的「完整价格表直接写在页面源码里」无从满足。
- 刚生成的项目没有数据库就打不开。请求在进页面之前就被环境校验拦成 500，手工补齐变量后仍不断报查库失败，还会连第三方脚本。

## What Changes

分两个合并请求，先 A 后 B，都合入主分支，不单独发版。

**A. 预告价格表**

- `template.config.ts` 新增布尔开关 `marketing.pricingPreview`，默认关。关闭时 `/pricing` 照旧 404；与 `billing.enabled` 同时开启时配置校验报错。
- 预告内容写在项目自有文件，只由定价页加载，不查库、不调支付。开启却没填好时，构建和本地开发直接停下。
- 页面沿用定价页的卡片，价格直接在服务端 HTML 里，写明尚未开放购买；没有购买入口，不输出 Product / Offer 结构化数据。
- 「有没有公开定价页」收敛成一个判断函数，路由、导航、站点地图、健康接口与检查都由它得出。
- 上线检查与发布后检查认得预告模式：必须有看得见的金额，必须没有购买入口和报价。正常收费模式的规则不变。

**B. 无数据库本地 Demo**

- `pnpm dev:demo` 与 `pnpm preview:demo` 两个显式命令，不建环境文件、不起数据库就能看全部公开页。不以「没配数据库」判断。
- Demo 下取库的地方返回「没有」，漏网的立即报明确错误；统计与人机验证脚本不外发；jobs 不启动。
- 构建、部署、运行三道拦截，预发与正式环境进不了 Demo；漏配数据库照旧失败。

## Capabilities

### New Capabilities

- `local-demo-mode`: 不依赖数据库与密钥的本地演示，以及阻止它进入预发与正式环境的拦截（B）

### Modified Capabilities

- `marketing-site`: 关闭计费时可选的只读预告价格表；公开定价页的统一判断（A）
- `runtime-config`: 预告开关与计费互斥，开启时内容必须完整（A）
- `system-health`: `pricing.pages` 标明预告模式（A）
- `project-bootstrap`: 生成新项目时不继承来源项目的预告开关与内容（A）；生成后可直接运行 Demo（B）

## Impact

- 代码：`packages/config`、`apps/web` 的定价路由与 SEO 清单、`apps/web/scripts/check-geo.mjs`、`scripts/deploy`、`deploy/selfhost`、生成器与模板同步。
- 已有项目同步后行为不变：开关默认关，没有数据库迁移，没有线上资源变化。
- 不改：内容安全策略默认值、静态文件登记与 `check-static-routing.ts`、首页脚本预算、`check:ui`、预发与正式环境缺数据库即失败的规则。
