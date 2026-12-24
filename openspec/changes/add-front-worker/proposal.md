# Proposal

## Why

首页是预渲染好的静态页，但现在要等 5 MB 左右的主程序启动完才能返回。2026-12-23 在模板预发的试验里，冷启动时首页首字节（扣除连接时间）中位数为 1043 ms；在前面加一个约 6 KiB 的小程序直接返回静态页后为 272 ms。瘦身主程序的路已经试过：#791 后启动 CPU 只从 486 降到 479 ms，随后由 #794 撤回。

本 change 只在模板预发落地并验收；正式网站不动，是否用某个站试点由主人在验收后决定。

## What Changes

- 新增前置 Worker，成为唯一公开入口：返回静态文件和预渲染页，执行项目闸门（www 跳转、多域名选页），生成请求编号，其余请求原样转给主 Worker。
- 主 Worker 不再有公开地址，不再查预渲染页、不再执行项目闸门；登录、支付、接口、流式对话、WebSocket、Durable Object、分享卡片、限流仍由它负责。
- 静态目录改为「文件存在才由静态层返回」；前置没有的文件再向主 Worker 要一次，两边都没有才回不缓存的 404。模板现有的「404 带一年缓存」随之消除。
- 发布流水线增加前置的构建、部署与版本核对；首次切换先部署前置，日常发布先部署主 Worker。
- 健康接口增加前置版本，发布后核对三个 Worker 的版本以及域名归属。
- Worker 预算增加前置一项：gzip 20 KiB、本机启动 50 ms。
- **BREAKING**：`apps/web/src/server/project-gate.ts` 由 `apps/web/src/front/project.ts` 取代，增加「最终响应」钩子；`staticFirst` 开关取消。
- **BREAKING**：Cloudflare 部署一律为前置加主 Worker 两层，不保留单 Worker 结构，不设开关。自托管不变。
- **BREAKING（仅模板预发）**：预发访问地址改变（见 design「需要主人拍板」）。

## Capabilities

### New Capabilities

- `front-worker`: 前置 Worker 的职责、转发保真、主 Worker 防绕过、静态文件回退、项目扩展点、大小上限与切换验收。

### Modified Capabilities

- `public-site-availability`: 项目闸门移到前置并取消 `staticFirst`；静态目录 404 不得长期缓存。
- `staging-deployment`: 部署顺序与部署后核对加入前置。
- `production-deployment`: 部署顺序、版本与域名核对加入前置。
- `system-health`: Cloudflare 健康响应加入前置版本。
- `platform-capabilities`: 主 Worker 沿用前置生成的请求编号。
- `project-bootstrap`: 生成器写出前置配置，自托管项目不带前置。

## Impact

- 代码：`apps/web` 的入口、静态资源、安全头、Wrangler 与 Vite 配置，`packages/config` 与 `packages/platform` 各增加一个轻量子入口。
- 工具：部署、发布门禁、预算、生成器、模板同步、CI 与 Nightly；完整位置见 design 第 8 节。
- 线上：Cloudflare 账号新增一个预发 Worker；切换时预发域名、测试支付回调和文件桶跨域设置要一起改。
- 费用：两个 Worker 之间的调用不另收请求费，两边的 CPU 时间都计费（[官方价格](https://developers.cloudflare.com/workers/platform/pricing/#service-bindings)，2026-12-24 核对）。
- 衍生项目：同步该版本时必须迁移闸门文件并做一次域名切换，属于不兼容升级。
