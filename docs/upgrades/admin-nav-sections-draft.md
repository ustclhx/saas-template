---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

MINOR，破坏性（admin-charts-console 第 5 批）。后台导航从 19 项合成 8 个栏目：概况、用户（含空间、积分、候补名单）、订单与退款（付款、一次性购买、订阅、退款审核）、作品审核（启用 studio 时）、模型（含套餐可用模型、回复反馈）、设置、操作记录、开发者（Webhook 事件、API 令牌、待本人确认）。同一栏目的页面在顶部用页内标签切换；手机上导航收进顶部菜单按钮打开的抽屉，内容首屏直接可见。原有页面地址都照常打开，并高亮所在栏目与标签。

- 插件后台菜单契约改动：`AdminNavEntry.group` 删除，改为 `section`（栏目 id）；`label` 由返回文字的函数改为后台文案键（字符串）；新增 `adminSections` 声明插件自己的栏目。studio 声明「作品审核」栏目，admin-mcp 的 API 令牌、待本人确认挂到「开发者」。
- 首页脚本不再带后台文案：第 3 批后，后台布局标题、插件菜单名与插件后台页面标题会把后台文案与后台语言运行时带进所有页面的水合脚本（单语言站首页多约 2.6KB gzip）。本版改为插件按文案键登记、服务端取字，后台标题在 `beforeLoad` 里按需加载；单语言构建的首页水合脚本比第 3 批之前还少约 3.1KB。构建后的首页包检查（`check-home-bundle`）会报出水合脚本里的后台文案。
旧分组 → 新栏目对照（必须执行的动作第 1 条按此改）：

| 旧分组 `group` | 新栏目 `section` |
|---|---|
| `people`（用户与空间） | `users` |
| `billing`（计费） | `orders`；套餐与模型类页面放 `models`，Webhook 类放 `developer` |
| `ai` | `models` |
| `operations`（运营） | 面向开发与对接的放 `developer`，记录类放 `audit`；也可用 `adminSections` 自建栏目（侧栏位置：概况 10、用户 20、订单与退款 30、作品审核 40、模型 50、设置 60、操作记录 70、开发者 80） |

- 后台页面 `head` 不再直接调用后台文案：标题在 `beforeLoad` 里经 `import()` 取好放进 `context.title`，`head` 读它（`check-admin-copy` 报出 head 里的后台文案调用）。

## 必须执行的动作

1. 项目自有插件登记了后台菜单（`web.ts` 的 `adminNav`）的：把 `group` 改为 `section`，按「概要」里的旧分组 → 新栏目对照表；`label` 改成后台文案键字符串（如 `label: 'demo_admin_nav'`），并删掉 `web.ts` 里对 `@web/paraglide-admin/...` 的导入。类型检查会报出没改的条目，`pnpm check` 的插件检查报出旧分组对应的新栏目；用 `adminSections` 自建栏目的，先在 `web.ts` 里用 `declare module '@web/features/plugins/contract.ts' { interface AdminPluginSections { <栏目 id>: true } }` 登记 id（参考 `plugins/studio/src/web/web.ts`），id 不能与核心栏目或其他插件的栏目同名；`label` 只收不带参数的文案键。详情页地址不在列表地址之下的，用 `matches` 登记路径前缀（如 admin-mcp 的 `matches: ['/admin/confirm']`），打开详情时栏目与标签照样高亮；matches 与核心页面或其他菜单地址相同时 `pnpm check` 报错。
2. 项目自有插件登记了后台概况「待处理」（`web.ts` 的 `adminPending`）的：`label` 由返回文字的函数改为不带参数的后台文案键，并加必填的 `order`（核心与模板插件的位置：退款待审 10、投诉待处理 20、作品待审核 30、待本人确认 40）。


3. 插件 `adminNav` 的 `count` 若用 `import()` 加载一个同时被后台页面静态导入的模块（如 `*.functions.ts`），改为加载一个只被按需加载的小模块（参考 `plugins/studio/src/web/admin-count.ts`）；否则打包会多出一个公共运行时分包、进所有页面的水合脚本，`pnpm build` 的客户端包检查会因它缺 sourcemap 失败。
4. 项目自加的后台路由（含插件后台路由）有 `head` 标题的，改成：
   `beforeLoad: async ({ context }) => ({ title: (await import('<标题模块>')).<函数>(context.admin.locale) })`、`head: ({ match }) => ({ meta: [{ title: match.context.title }] })`。标题模块只导出取标题的函数、别处不静态导入（参考 `plugins/admin-mcp/src/web/admin-titles.ts`）。带后台文案的 `pendingComponent`（加载骨架）加 `codeSplitGroupings: [['component'], ['pendingComponent'], ['errorComponent']]` 单独拆包。`beforeLoad` 写在 `loader` 之前。
5. 项目代码或测试用过 `features/admin/nav.ts` 的 `getAdminNavGroups` / `getAdminNav` 的，改用 `getAdminSections(admin.navLabels)`（返回栏目及其 `tabs`）；`extensions.ts` 的 `pluginAdminNav(plugins, group)` 第二个参数改为栏目 id。
6. 端到端测试里经后台侧栏点进某个页面的，改为先点栏目、再点页内标签（`e2e/fixtures.ts` 的 `openAdminTab(page, '<栏目文案键>', '<标签文案键>')`）；手机宽度下导航在抽屉里，先点菜单按钮。

## 配置变更

- 后台文案新增 `admin_nav_*` 键（栏目与标签名、菜单按钮），删除 `admin_users_workspaces`、`admin_billing`、`admin_ai`、`admin_operations`；`admin_confirm_nav` 改为「待本人确认 / Awaiting your confirmation」，`admin_admin_sections` 中文改为「后台栏目」，`admin_admin` 中文改为「后台」；新增 `admin_pending_refunds`、`studio_admin_pending_reports`、`studio_admin_pending_review`（概况「待处理」名称）。项目改过这些键的文字时随同步核对。

## 数据库变更

无

## 部署顺序

无

## 验证

- `pnpm check`、`pnpm typecheck`、`pnpm build` 通过；构建输出「首页包检查通过」，没有后台文案告警。
- 桌面打开 `/admin`：侧栏 8 个栏目（未启用 studio 时 7 个；关闭计费时没有「订单与退款」「模型」）。打开旧地址如 `/admin/billing/webhooks`，侧栏「开发者」高亮、页内标签「Webhook 事件」选中。
- 390 宽打开 `/admin`：首屏是概况内容，没有整块导航；点顶部右侧的菜单按钮，抽屉从右侧滑出，关闭按钮在菜单按钮原位置；点栏目后抽屉关闭、焦点回到菜单按钮。

## 回滚

只回退代码，无数据或配置需要还原。

## 已知问题

无
