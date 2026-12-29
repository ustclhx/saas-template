# Proposal

## Why

首页是预渲染好的静态页，但现在要等 5 MB 左右的主程序启动完才能返回。2026-12-23 在模板预发的试验里，冷启动时首页首字节（扣除连接时间）中位数为 1043 ms；在前面加一个约 6 KiB 的小程序直接返回静态页后为 272 ms。瘦身主程序的路已经试过：#791 后启动 CPU 只从 486 降到 479 ms，随后由 #794 撤回。

提速主要针对日韩访客访问美东。主 Worker 现在默认在访客附近运行，登录、工作台这类页面要一步等一步地查库，每次都跨洋。实测放在库旁边的弗吉尼亚，每次查库只要 13–18 ms。但若没有前置就整体搬过去，首页也会一起变远，所以两步一起设计。

本 change 只在模板预发落地并验收；正式网站不动，是否用某个站试点由主人在验收后决定。

## What Changes

- 新增前置 Worker，成为唯一公开入口：返回静态文件和预渲染页，执行项目闸门（www 跳转、多域名选页），生成请求编号，其余请求原样转给主 Worker。
- 主 Worker 不再有公开地址，不再查预渲染页、不再执行项目闸门；登录、支付、接口、流式对话、WebSocket、Durable Object、分享卡片、限流仍由它负责。
- 前置留在访客附近；主 Worker 显式放到数据库附近，动态请求只跨洋一次。放置地区以实测对照表为准，发布前后都核对。
- 登录、注册、忘记密码页现在是动态页，改为预渲染并由前置返回；只在 Cloudflare 上改，且要先满足 design 第 13 节的四个前提。定价页保持服务端直出，价格与报价随 HTML 返回；刚启动又没有目录时最多等 3 秒读库，发布后检查各语言定价页的价格。
- 静态文件沿用 0.27.0 的规则（文件存在才由静态层返回，缺失时回不缓存的 404）；前置没有的文件再向主 Worker 要一次。
- 发布流水线增加前置的构建、部署与版本核对；首次切换先部署前置，日常发布先部署主 Worker。
- 健康接口增加前置版本，发布后核对各 Worker 的版本以及域名归属。
- 限流改为 Durable Object 精确计数，放在新增的计数 Worker 里；原生限流绑定全部移除（design 第 14 节）。主 Worker 放到数据库旁边后，原生绑定拦不住逐个尝试的登录。
- Worker 预算增加前置一项：gzip 20 KiB、本机启动 50 ms。
- **BREAKING**：`apps/web/src/server/project-gate.ts` 由 `apps/web/src/front/project.ts` 取代，增加「最终响应」钩子；`staticFirst` 开关取消。
- **BREAKING**：Cloudflare 部署一律为前置加主 Worker 两层，不保留单 Worker 结构，不设开关。自托管不变。
- **BREAKING**：每个 Cloudflare 部署环境必须写明主 Worker 的运行位置，或显式关闭。
- **BREAKING**：`ratelimits` 绑定不再允许，插件清单不再支持 `rate_limit` 绑定；每个部署环境多一个计数 Worker。
- **BREAKING（仅模板预发）**：预发访问地址改为 `staging-app.ezarouter.cc`。

## Capabilities

### New Capabilities

- `front-worker`: 前置 Worker 的职责、转发保真、主 Worker 防绕过与运行位置、静态文件回退、项目扩展点、大小上限与切换验收。

### Modified Capabilities

- `marketing-site`: 定价页由服务端直出价格与报价；本实例完全没有正式目录时允许有上限地等读库，加载态不得缓存。
- `user-auth`: Cloudflare 上登录、注册、忘记密码页预渲染，登录方式与验证组件不得取自构建环境的假值。
- `public-site-availability`: 项目闸门移到前置并取消 `staticFirst`。
- `staging-deployment`: 部署顺序与部署后核对加入前置，并核对主 Worker 的运行位置。
- `production-deployment`: 部署顺序、版本与域名核对加入前置，并核对主 Worker 的运行位置。
- `cache-rate-limit`: Cloudflare 上的限流改为每键精确计数，出错或超时返回 503。
- `deploy-resource-provisioning`、`release-site-isolation`: 去掉限流命名空间编号的规则，改查计数 Worker 的绑定。
- `system-health`: Cloudflare 健康响应加入前置版本。
- `platform-capabilities`: 主 Worker 沿用前置生成的请求编号。
- `project-bootstrap`: 生成器写出前置与计数 Worker 配置，自托管项目不带前置；不再分配限流号段。

## Impact

- 代码：`apps/web` 的入口、静态资源、安全头、Wrangler 与 Vite 配置，`packages/config` 与 `packages/platform` 各增加一个轻量子入口。
- 工具：部署、发布门禁、预算、生成器、模板同步、CI 与 Nightly；完整位置见 design 第 8 节。
- 线上：Cloudflare 账号新增两个预发 Worker（前置、限流计数）；切换时预发域名、测试支付回调和文件桶跨域设置要一起改。
- 费用：两个 Worker 之间的调用不另收请求费，两边的 CPU 时间都计费（[官方价格](https://developers.cloudflare.com/workers/platform/pricing/#service-bindings)，2026-12-24 核对）。
- 搜索：定价页 HTML 照旧直接带金额和报价数据，不执行脚本也看得到；代价是日韩访客每次打开慢约一个往返（主人 2026-12-29 定）。
- 发版：合并到 main 之后、试点结论之前，不发带新结构的模板版本；紧急修复先撤回合并，按现有门槛发版后再重新合入。
- xuanxue-saas：将来采用时去掉「登录 Worker」，保留它的积分与断开续做修复（design 第 12 节）。
- 衍生项目：同步该版本时必须迁移闸门文件并做一次域名切换，属于不兼容升级。
