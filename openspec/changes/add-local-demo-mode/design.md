# Design

## Context

定价页由服务端逐次渲染，价格随 HTML 返回（add-front-worker design 第 13 节）。关闭计费时，路由、导航、页脚、站点地图、健康接口各自判断 `billing.enabled`，要多一种「有页面但不收费」的状态，就得先把判断收到一处。首页脚本离 220,000 B 上限只剩约 2 KB，而定价路由的 `loader`、`beforeLoad`、`head`、`pendingComponent` 都随路由树进入每个页面。

## Goals / Non-Goals

**Goals**：没接支付也能公开价格；没有数据库也能在本机看全部公开页；两者都不能让正式环境悄悄降级。

**Non-Goals**：首页不显示预告价；不做按域名的不同预告价（真实目录也是全站共用一份）；生成器不加参数；不放宽内容安全策略。需要 WebAssembly 或 Worker 的项目自己按需放开，B 只在文档补写法。

## Decisions

### 决策 1：开关只有一个布尔值，内容在项目自有文件（A）

`marketing.pricingPreview` 随模板配置进入所有页面，只占一个布尔值。价格与说明放 `apps/web/src/features/marketing/pricing-preview.project.ts`，只被定价页的 `component` 引用，不放进 `loader`：`loader` 不拆包，会把内容带进首页。

内容按「一张卡一项」写：名称、价格（月付、年付或一次性，整数最小货币单位）、包含内容。不用真实目录的 `PlanFeatures`：那些字段绑定积分与席位，还没接支付的站不一定有。

### 决策 2：二选一与内容完整性在配置阶段就报错（A）

- `billing.enabled` 与 `marketing.pricingPreview` 同时为真，`defineTemplateConfig` 报错。静默以其中一个为准会留下过时的价格没人发现。
- 开关打开但没有内容、缺语言、金额不是非负整数、币种无效，在加载 Vite 配置时报错，本地开发、Cloudflare 构建和自托管构建都会停下。不回退到示例套餐，示例金额不能当成真价格公开。

### 决策 3：一个判断函数 `publicPricing()`（A）

`apps/web/src/features/marketing/public-pricing.ts` 返回 `'live'`（正在收费）、`'preview'`（只读预告）或 `null`（没有公开定价页）。浏览器会加载的代码（路由、导航、页脚、首页按钮、页面标题）用 `pricing-mode.ts` 的 `PRICING_MODE`，它就是这个函数对本项目配置的结果；浏览器生产构建把它定成固定值，没开预告时预告页换成空组件，首页脚本只多 120 B。各处对照：

| 位置 | 怎么得出 | 开关关、计费关 | 预告 | 收费 |
|---|---|---|---|---|
| 路由 `routes/pricing.tsx` | 直接调用 | 404 | 预告页 | 真实价格 |
| 页头导航 `site-header.tsx` | 直接调用 | 无链接 | 有 | 有 |
| 页脚 `site-footer.tsx` | 直接调用 | 无链接 | 有 | 有 |
| 首页主区「查看定价」按钮 `sections/hero.tsx` | 直接调用 | 不显示（以前是点了没反应的按钮） | 去定价页 | 去首页价格区 |
| 公开页清单 `seo/pages.ts` | 直接调用 | 不列 | 列 | 列 |
| `/sitemap.xml`、`/llms.txt`、分享图、内链图 | 取自公开页清单 | 不含 | 含 | 含 |
| `/robots.txt` | 不提定价页：只禁私有路径，公开页默认可抓；`check:geo` 按本表核对它没有被禁 | 不变 | 可抓 | 可抓 |
| 链接检查 `check-links.mjs` | 取自线上站点地图 | 不查 | 查 | 查 |
| `/api/health` 的 `pricing.pages` | `pricingAddresses()` 调用 | 空数组 | 每项带 `preview: true` | 与原来逐字节相同 |
| 环境校验失败时仍渲染 `pricing-runtime.ts` | 直接调用 | 照常 500 | 渲染 | 渲染 |
| 上线检查 `check:geo` | 直接调用 | 不查定价页 | 按预告规则 | 规则不变 |
| 发布后检查 `check-pricing-html.mjs`、自托管 `health.py` | 取自健康接口 | 写明跳过 | 按预告规则 | 规则不变 |
| 构建产物用例 `test/front/built.ts` | 直接调用 | 断言 404 | 断言预告 | 断言报价 |
| 全关组合验收 `selfhost-features-routes.mjs` | 固定组合，两个开关都关 | 断言 404 | 不涉及 | 不涉及 |
| 首页价格区 `routes/index.tsx` | 仍只看 `billing.enabled` | 无 | 无（见非目标） | 有 |
| 账单、后台计费、支付回调、`withBilling` 接口 | 仍只看 `billing.enabled` | 404 | 404 | 有 |

### 决策 4：预告页不给任何「可以买」的信号（A）

- 套餐区里没有链接和按钮，不放不可点的假按钮。不上报 `paywall_view`。
- 不输出 `Product`、`Offer`，只留面包屑。`InStock`、`PreOrder` 都表示现在能付款，`OutOfStock` 表示卖完了，都不符合事实。
- 月付、年付同时写在卡片上，不做切换，不执行脚本也能一次读完。
- 不复用定价页的问答与积分规则：它们讲的是积分、取消订阅，没开收费时都不成立。

### 决策 5：检查从健康接口知道当前是哪种模式（A）

页面自称 `data-pricing-state="preview"` 不能作准：正在收费的站误显示预告页，会因为「没有购买入口」反而通过。所以健康接口给每个地址标明 `preview`，检查按它选规则，页面状态与它不一致就失败。

预告区把应显示的金额写在 `data-pricing-amounts`，检查逐笔核对它们出现在同一块看得见的文字里，与报价用同一套匹配。规则仍只有一份 `scripts/deploy/pricing-html.mjs`，自托管随发布包带上。

预告内容写在代码里，检查失败时要改好重新发布，提示与真实价格不同（后者修好数据库后只重跑检查）。

### 决策 6：Demo 由显式命令打开（B）

Cloudflare 目标没有 `DATABASE_URL`，自托管漏配它又必须失败，所以不能用「缺数据库」判断。`pnpm dev:demo`、`pnpm preview:demo` 设置 Demo 标记；以构建期常量为准，主机名只作提示，请求头可以伪造。

### 决策 7：Demo 的降级收在一个运行时标记上（B）

环境校验、公告读取与轮询、模拟登录横幅、语言与会话中间件、后台守卫、统计、人机验证都读同一个标记。取库一律返回「没有」；漏网的调用立即抛出写明 Demo 的错误，不等连接超时。登录等页面写明未接数据库，提交接口返回 503；健康接口返回 503。

### 决策 8：三道拦截（B）

1. 构建：Demo 产物写到单独目录并带标记；正式产物检查断言不含 Demo 分支；CI 与指定了环境的构建带 Demo 标记时直接失败。
2. 部署：部署脚本拒收带标记的产物。
3. 运行：预发与正式环境出现 Demo 变量即启动失败；没有 Demo 标记又缺数据库时照旧失败，本机的报错写明可改用 `pnpm dev:demo`。

## Risks / Trade-offs

- 预告页的代码会进入定价页自己的分包，开着收费的站打开定价页会多下载一点；首页不受影响。数字写在合并请求里。
- 预告价格是对外承诺。文案写明是计划价格、以开放时为准。
- 两个目标共用同一套页面代码，自托管没有差异。

## Migration Plan

没有数据库迁移。开放收费时，把预告价格录入真实套餐，打开 `billing.enabled` 并关掉 `marketing.pricingPreview`；忘记关会报错。地址、站点地图和分享图不变。撤回时还原合并请求即可。
