---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

MINOR，破坏性（admin-charts-console 第 3 批）。后台语言与站点前台脱钩：所有项目的后台固定提供中文和英文，与站点是否开多语言、开了哪些语言无关。

- 后台文案单独编成一个 Paraglide 工程：`apps/web/messages-admin/{en,zh}/` → `apps/web/src/paraglide-admin/`（生成，已在 gitignore）。原 `apps/web/messages/<语言>/admin*.json` 已搬过去；插件后台文案放 `plugins/<id>/messages-admin/{en,zh}/`，由插件清单新字段 `adminMessages: 'messages-admin'` 声明（目录名固定）。
- 后台代码（`routes/admin/**`、`features/admin/**`、插件后台页面）只从 `paraglide-admin` 导入文案；站点代码不引用后台文案；站点文案不再有 `admin_` 开头的键。新守卫 `scripts/check-admin-copy.mjs` 接入 `pnpm check`（按语法树解析导入，公开页面经其他模块间接引用后台文案也报错），报错写明文案该搬到哪个目录。
- 后台语言按 Cookie `admin_locale` → 浏览器语言（中文任何变体都用中文，权重为 0 的不算）→ 英文，由服务端解析；侧栏底部常驻「后台语言」切换，管理员主动选择时才写 Cookie，不改账号语言。后台页面的 `<html lang>` 由服务端按后台语言输出。`/admin` 响应带 `Cache-Control: private, no-store` 与 `Vary: Cookie, Accept-Language`。
- 代登录横幅与全站公告横幅出现在所有页面，从 `features/admin/` 挪到 `features/app-shell/`，改用站点文案（新文件 `messages/<语言>/site-banners.json`，文字不变）。

## 必须执行的动作

1. 同步后跑 `pnpm check`，按 `check-admin-copy` 的报错处理项目自加的后台文案：自加的后台文案键（`messages/<语言>/admin*.json` 里的、站点文案里 `admin_` 开头的）搬进 `apps/web/messages-admin/en/` 与 `zh/` 下同名文件，中英文都要有；其他语言的后台文案文件（如 `messages/ja/admin.json`）直接删除，后台只有中英文。
2. 项目自加的后台页面、后台组件与后台测试，把 `paraglide/messages.js`、`paraglide/runtime.js` 的导入改为 `paraglide-admin/messages.js`、`paraglide-admin/runtime.js`；后台页面用到的通用文字（如「取消」）在 `messages-admin` 里另建后台键；站点与后台共用的组件改为由调用方传入文字。后台路由（含插件后台路由）`head` 里的标题按 [后台导航升级说明](admin-nav-sections-draft.md) 第 3 条改：head 不直接调用后台文案，标题在 `beforeLoad` 里经 `import()` 取（`pnpm check` 会报出 head 里的后台文案调用）。端到端测试取后台文字的 `message('<键>')` 改为 `adminMessage('<键>')`（从 `e2e/fixtures.ts` 导入，缺省英文），`message` 只查站点文案。
3. 项目自有插件带后台文案的：把后台页面用的文案文件从 `plugins/<id>/messages/<语言>/` 搬到 `plugins/<id>/messages-admin/{en,zh}/`，在 `plugin.ts` 加 `adminMessages: 'messages-admin'`；插件只剩后台文案时去掉原来的 `messages` 字段。目录名固定为 `messages-admin`，`pnpm check`（其中的 `node scripts/check-plugins.mjs`）校验字段取值、目录存在，以及有 `messages-admin/` 目录却没声明的插件。
4. 项目代码或测试里引用了 `features/admin/impersonation-banner.tsx` 或 `features/admin/settings-announcement-banner.tsx` 的，改为 `features/app-shell/impersonation-banner.tsx`、`features/app-shell/announcement-banner.tsx`（`vi.mock` 路径一起改）；在站点自有语言里补译 `site-banners.json` 的 5 个键。
5. 项目自己维护的 CDN 或反向代理缓存规则若对 `/admin` 做了缓存，删掉，后台响应由应用声明不进共享缓存。

## 配置变更

- 新 Cookie `admin_locale`（值 `en` 或 `zh`，只决定后台语言），不涉及密钥或环境变量。
- 插件清单可选字段 `adminMessages`，取值固定为 `'messages-admin'`（相对插件目录）。
- `.gitignore`、selfhost `app.Dockerfile.dockerignore`、`apps/web/turbo.json` 与 `apps/jobs/turbo.json` 新增 `admin.inlang`、`paraglide-admin` 两项生成物，随同步带入。

## 数据库变更

无

## 部署顺序

无

## 验证

- `pnpm check`（含 `check-admin-copy`）、`pnpm typecheck`、`pnpm test` 通过。
- 中文浏览器打开 `/admin` 为中文；侧栏底部「后台语言」切到 English 后刷新仍为英文，账号语言不变；繁体中文浏览器打开为中文。
- 单语言项目（`i18n.enabled: false`）`/zh` 仍为 404，站点地图与预渲染页面不变。

## 回滚

只回退代码。`admin_locale` Cookie 在旧代码里不被读取，无需清理。

## 已知问题

无
