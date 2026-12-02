## 0. 分组、依赖与并行

- 标记：〔现在〕规划合并后即可开始；〔第 N 组〕表示依赖该组合并；〔设计师〕〔协调者〕标明执行人或确认人。
- 实现要等本规划 PR 合并后再排。每个界面 PR 都附第 2 组脚本生成的触屏模拟截图（390 宽，浅色与深色）与一张桌面对照截图，交设计师评审；
  截图写入 `EVIDENCE_DIR`，PR 只引用路径。
- 依赖关系：

  | 组 | 依赖 | PR | 说明 |
  |---|---|---|---|
  | 第 1 组 规划与确认 | 无 | 本规划 PR | 已完成 |
  | 第 2 组 截图脚本 | 无 | 1 个 | 〔现在〕只新增文件，先在 main 上跑出「改动前」基线 |
  | 第 3 组 核心 | 第 2 组 | 1 个 | `size-context.tsx` 与 Button，以及经 `control` 自动生效的组件、必须同时修的调用方 |
  | 第 4 组 行与列表 | 第 3 组 | 1 个 | 侧边栏、分页、Checkbox / Switch / Label 行、组件内的紧凑按钮组 |
  | 第 5 组 页面排查 | 第 3 组 | 1 个 | 与第 4 组并行，只改 `apps/web/src` 与 `plugins/` |
  | 第 6 组 发布与衍生项目 | 第 3 至 5 组 | 协调者 | 不提前勾选 |

- 共享文件：
  - 第 3、4 组都改 `packages/ui` 与 `UPSTREAM.md`，按顺序合并；
  - `components.lock.json` 冲突时按并行计划 §3 第 8 条运行 `pnpm ui:lock` 重新生成。
- 章节占用：本 change 只改 `docs/design-system.md` 的 §3.3 density 一行与 §4 的触控说明（由第 3 组完成，第 4 组只补 §4 同一条）。
- 与其他 change 的合并顺序见 design.md「与本线其他 change 的关系」。建议第 3 组先于 `add-ui-scale-rules` 第 6 组（R1–R4）合并。

## 1. 规划与设计确认

- [x] 1.1 原型副本与索引：
  - 设计稿 `canvas.json`、`Main.dc.html`、`Impact.dc.html`、`Main.png`、`Impact.png` 原样复制到 `docs/design-system/prototypes/touch-targets/`；
  - 在 `docs/design-system/prototypes/README.md` 登记一行，「所属 change」为 add-ui-touch-targets。

  验证：五个文件与设计师副本逐字节一致（`cmp`），内容中没有密钥、个人邮箱或账号信息。（本规划 PR 完成。）
- [x] 1.2 确认 design 决策 6（紧凑密度下上下堆叠的列表行在触屏上一律 44）：
  - 设计师 2026-12-02 选 A；使用者同日确认「按你的建议执行吧」（在设计师的聊天中答复）；
  - 规格与 4.5 按 A 定稿，原型索引「控件触屏高度」一行补记这一修订。
  验证：`openspec validate add-ui-touch-targets --strict` 通过。〔使用者已确认〕

## 2. 触屏截图脚本（一个 PR）

- [x] 2.1 新建 `apps/web/e2e/touch-targets.spec.ts`（design 决策 8）：
  - 触屏组用 `test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })`，开头断言 `matchMedia('(pointer: coarse)').matches` 为 true；
  - 桌面组用默认桌面设备，1440×900；
  - 页面：
    1. `/login`；
    2. `/app/$slug/settings`，用 `register()` 夹具；
    3. `/account`（个人资料表单）：默认单租户下空间设置页没有表单控件，由它承担「设置表单」一项；
    4. `/admin/feedback`，用 `fixtureDb()` 写一条反馈，沿用 `admin-*.spec.ts` 的管理员夹具；
    5. `/pricing`；
    6. 工作台手机抽屉：点 `SidebarTrigger`；
    7. 抽屉中打开的账户菜单。
  - 每页浅色与深色各一张，桌面组截登录页与后台列表；
  - `TOUCH_HIT_OVERLAY=1` 时另存带点击区域叠加的 `-hit` 截图；
  - 截图写入 `${EVIDENCE_DIR:-test-results/evidence}/touch-targets/<git 短 SHA>/<页面>-<mobile|desktop>-<light|dark>[-hit].png`。

  本组只截图，不断言高度（高度断言由第 3 组加入）。
  验证：`pnpm --filter @saas/web exec playwright test e2e/touch-targets.spec.ts` 在 main 上通过，并生成 16 张基线截图（触屏 7 页 × 2，桌面 2 页 × 浅色）；基线提交到证据库。〔现在〕
  完成：默认配置会被 Nightly 的完整 e2e 选中，改由独立的 `playwright.touch-targets.config.ts` 运行（默认配置忽略该用例），
  命令为 `pnpm --filter @saas/web exec playwright test -c playwright.touch-targets.config.ts`；协调者要求补入 `/account` 后，
  在 main（fc36409c）上 16 项通过，全部基线按该 SHA 重新生成，在证据库 `add-ui-touch-targets/touch-targets/fc36409c/`。

## 3. 核心：尺寸阶梯与 Button（一个 PR，依赖第 2 组）

- [x] 3.1 `packages/ui/src/lib/size-context.tsx`（决策 2）：
  - 新增并导出 `touchHitClass`、`touchHitYClass`、`touchRowClass`；
  - default 档 `control` 改为 `h-9 pointer-coarse:h-11`，`segmentItem` 改为 `h-7 pointer-coarse:h-9`，compact 档不变；
  - `controlHeight` 与 `control` 的注释写明触屏取值。

  验证：`pnpm --filter @saas/ui typecheck` 通过。
  完成：三个常量与 `fieldTouchClass` 一样从 `size-context.tsx` 导出（不进包主入口）。
- [x] 3.2 `button.tsx`（决策 3）：
  - default 加 `pointer-coarse:h-11`，lg 加 `pointer-coarse:h-11`，icon 加 `pointer-coarse:size-11`；
  - 基础类加 `touchHitClass`；
  - 文件头注释说明 `::before` 是底色层、`::after` 是触屏点击区域。
  - 去掉 page-states 中卡片内按钮在 390 宽抬到 36 的 max-sm 覆盖（add-ui-state-components 遗留，由 pointer-coarse 统一处理）。

  验证：见 3.6。
  完成：#560 合并后 rebase 一并去掉（`EmptyState` 的 `actionClassName` 与 `ErrorState` 重试按钮的 `max-sm:h-9 max-sm:pr-4`），
  inline 的 sm 按钮在触屏上外观 32、点击区域 44；§4 页面状态一句与 UPSTREAM 同步改写；截图 `page-states-mobile-*`。
- [x] 3.3 经 `control` 自动生效之外、本组必须同时改的组件：
  - `textarea.tsx:51` default 加 `pointer-coarse:min-h-[84px] pointer-coarse:py-[11px]`；
  - `combobox.tsx:1014` default 加 `pointer-coarse:min-h-11 pointer-coarse:py-[9px]`；
  - `input.tsx` 中 `type="file"` 的 `py-[7px]` 加 `pointer-coarse:py-[11px]`；
  - `language-menu.tsx:106` 删除 `max-md:h-11`；
  - `radio-group.tsx:393` 改为引用 `touchRowClass`。

  验证：见 3.6。
- [x] 3.4 调用方压低尺寸的位置补「触屏保持原样」（决策 3、4）：
  - `packages/ui/src/components/input-message.tsx:282` 发送按钮加 `pointer-coarse:size-8`；
  - `packages/ui/src/components/embedded-chat.tsx:268` 关闭按钮加 `pointer-coarse:size-8`；
  - `apps/web/src/features/ai/subject-chat.tsx:287,323` 两个 icon 按钮加 `pointer-coarse:size-8`；
  - `plugins/media/src/web/ai-media/parameter-form.tsx:148` 的 `<Input type="checkbox" className="h-4 …">` 改用 `Checkbox`，或加 `pointer-coarse:h-4`。按表单提交是否依赖原生 `<input>` 决定，PR 中写明原因。

  复核命令（实施时重跑，确认没有新增）：
  ```sh
  grep -rnE '<(Button|Input|Textarea|SelectTrigger)\b[^>]*className=[^>]*\b(h|size|min-h)-[0-9]' apps/web/src plugins packages/ui/src --include='*.tsx'
  ```
  验证：触屏截图中对话页发送按钮、嵌入式对话面板关闭按钮与鼠标设备一致。
  完成：复核命令只列出 `h-11` / `size-11` 的已达标位置，无新增；另用跨行 JSX 扫描确认同样无新增。媒体参数表单提交读取 React 状态
  （`params`），不依赖原生表单字段，因此改用 `Checkbox`（鼠标设备上该处由原生复选框变为共享 Checkbox 外观）。
  发送按钮在 `/dev/ui#chat` 的触屏截图中断言高 32；嵌入式面板关闭按钮由同一类名覆盖，未单独截图。
- [x] 3.5 `packages/ui/test/touch-targets.test.tsx`（决策 7）：
  - default 档的 Input、SelectTrigger、Tabs 标签、MenuItem、Button default / lg / icon 含触屏高度类，compact 档不含；
  - Button sm / icon-sm / compact 含 `touchHitClass`；
  - `cn('h-9 pointer-coarse:h-11', 'h-8')` 保留 `pointer-coarse:h-11`；
  - 发送按钮含 `pointer-coarse:size-8`。

  验证：`pnpm --filter @saas/ui test` 通过。
- [x] 3.6 `e2e/touch-targets.spec.ts` 加入高度断言：
  - 触屏组：登录页输入框与提交按钮高 44；后台列表行操作按钮高 32；打开的菜单中每个 `[role=menuitem]` ≥ 44；
  - 桌面组：Button default 与 Input 高 36。

  验证：
  - 本组分支上该 spec 通过，新截图写入证据库，与第 2 组基线逐张对照，并与设计稿副本 `Impact.dc.html` 的登录表单、成员列表、下拉菜单三组对照；
  - 桌面截图与基线无差异；
  - 设计师评审通过。

  完成（设计师 2026-12-02 看图评审通过，协调者转达）：另加断言 `/dev/ui#chat` 的发送按钮触屏高 32。第 2 组脚本的触屏整页截图用 `fullPage`，
  Chromium 截取视口之外时会关掉触屏模拟（截出鼠标外观），改为拉高视口截取并在截图后再断言指针类型；
  基线按修正后的脚本在 main a5650177 上重截。截图与对照说明在证据库 `add-ui-touch-targets/touch-targets/`。
  评审 R1（相邻小号按钮的扩展区盖住邻居）在本组一并处理：
  - 全量扫描 packages/ui、apps/web、plugins 中小号 Button 与相邻控件间距小于 8 的位置，逐个按规则 1、2 处理（清单与处理方式见 PR #569 描述），
    其中包括 4.4 的两处与 5.1 的三处 studio 位置；输入区工具条触屏上 `pt-2`，发送按钮扩展区不再盖住输入框底边；
  - 新增 `e2e/touch-hit.ts` 相交检查：touch-targets 每个触屏页面、`ui-preview.spec.ts` 对整个 `/dev/ui`（Nightly 完整 e2e 会运行）；
  - 登录页触屏 44 / 鼠标 36 的高度断言放进 CI 的 e2e-smoke（`smoke.spec.ts`，约 0.5 秒）。
- [x] 3.7 文档与指纹（决策 9）：
  - `docs/design-system.md` §3.3 density 一行补触屏说明；
  - §4「规则」加「触控目标」一条：判断方式、各尺寸取值、规则 1–3、compact 输入框的限制，并引用原型索引 touch-targets 一行；
  - §4 LanguageMenu 一句改为「触屏行高 44px」；
  - `packages/ui/UPSTREAM.md` 中 size-context、button、textarea、combobox、input、language-menu、radio-group、input-message、embedded-chat 各行补「模板改动」；
  - 运行 `pnpm ui:lock`。

  验证：`pnpm check`、`pnpm typecheck`、`pnpm check:deps`、`pnpm test` 通过；`pnpm check:ui` 中组件指纹无差异。

## 4. 行与列表（一个 PR，依赖第 3 组）

- [x] 4.1 侧边栏（决策 3 表）：
  - `sidebar-menu.tsx`：条目（:1109-1116）default、子条目（:1656）default、骨架（:1472）default 加 `pointer-coarse:h-11`；行操作（:1307-1308）加 `touchHitYClass`；
  - `sidebar-core.tsx`：分组操作（:1706-1710）加 `touchHitYClass`；可折叠分组标题（:1611）与搜索框（:1319）加 `pointer-coarse:h-11`。

  验证：工作台手机抽屉截图中导航项高 44，行操作可点区域不盖住相邻条目；`sidebar.test.tsx` 增加类名断言并通过。
  完成：sm 与紧凑密度的条目、子条目一并触屏 44（4.5）；行的 `--row-h` 触屏上随之为 44（徽标与行操作按它居中，lg 的 has- 规则更具体，仍为 48）；
  可折叠分组的操作组触屏上随标题加高、单个分组操作下移到 `top-4.5`，与 44 高的标题居中。默认工作台与 `/dev/ui` 没有行操作、分组操作与可折叠分组，
  这几处由 `sidebar.test.tsx` 断言类名；抽屉截图断言导航项高 44（`drawer-mobile-*`）。设计师评审待进行。
- [x] 4.2 分页 `pagination.tsx:57,63`：`itemClass` 加 `pointer-coarse:h-11`，`numberClass` 加 `pointer-coarse:w-11`。
  验证：`linking.test.tsx` 增加类名断言并通过；博客 hub 第 2 页的触屏截图中三项在 390 宽内不折行。
  完成：模板默认只有两篇公开文章，博客 hub 没有第 2 页（`/blog/page/2` 为 404），改截 `/dev/ui#linking` 中同一 Pagination 的三组示例
  （第 5 / 12、1 / 3、2 / 2 页），断言每组项高 44、同一行不折行（`pagination-mobile-*`）。设计师评审待进行。
- [x] 4.3 Checkbox、Label、Switch：
  - `checkbox.tsx` 加 `touchHitClass`；
  - `label.tsx:10` 加 `pointer-coarse:has-[[data-slot=checkbox]]:min-h-11`；
  - `switch.tsx:324` default 加 `touchRowClass`，无标签时加 `touchHitClass`。

  验证：`components.test.tsx` 断言包住 Checkbox 的 Label 带触屏行高、不含 Checkbox 的 Label 不带；后台设置页（`routes/admin/settings.tsx:100`）触屏截图中复选框整行高 44。
  完成：Switch 紧凑尺寸带标签的行不变（独立控件，决策 6）；截图 `admin-settings-mobile-*`（9 个复选框行都断言 44）与 `/dev/ui#choice`（`choice-mobile-*`）。
  设计师评审待进行。
- [x] 4.4 组件内间距不足 8 的小按钮组（决策 5 规则 2）：
  - `message-feedback.tsx:209`：`gap-0.5`，两个 icon-sm 与一个 compact 按钮。改 `pointer-coarse:gap-2`；若设计师不接受触屏上变宽，改用 `touchHitYClass`；
  - `daily-claim-notice.tsx:89`：`gap-1`，一个 sm 与一个 icon-sm。改 `pointer-coarse:gap-2`。

  验证：带 `-hit` 叠加的触屏截图中扩展区不盖住相邻按钮；设计师评审通过。
  完成：在第 3 组 PR #569 中按评审 R1 一并完成（两处都改 `pointer-coarse:gap-2`），`-hit` 叠加图 `business-chat`、`business-credits` 交设计师看。
  `UPSTREAM.md` 的 message-feedback、daily-claim-notice 两行已在该 PR 补写，4.6 不必重复。
- [x] 4.5 紧凑密度的列表行（决策 6，选 A，使用者已确认）：
  - `sizeMap` 增加 `row` 字段（default 同 `control`，compact 为 `h-7 pointer-coarse:h-11`）；Select 选项（`select.tsx:678`）、Combobox 选项（`combobox.tsx:1572`）、MenuItem（`menu-item.tsx:190`）、命令面板行（`command-menu.tsx:1365`）改读 `row`；侧边栏 sm / compact 条目与 RadioGroup compact 行加 `pointer-coarse:min-h-11`；

  验证：对话页模型选择器（`features/ai/model-picker.tsx:42`）展开后的触屏截图；`touch-targets.test.tsx` 增加对应断言。
  完成：`row` 的 compact 档为 `h-7 pointer-coarse:h-11`；RadioGroup 紧凑行加 `touchRowClass`；侧边栏 sm / compact 条目与子条目加 `pointer-coarse:min-h-11`，
  骨架同高。对话页截图 `model-picker-mobile-*` 断言触发器 28、选项行 44（测试写入一个模型）。设计师评审待进行。
- [x] 4.6 文档与指纹：
  - `UPSTREAM.md` 中 sidebar-menu、sidebar-core、pagination、checkbox、label、switch、message-feedback、daily-claim-notice 各行补「模板改动」，以及 4.5 涉及的 select、combobox、menu-item、command-menu；
  - §4 触控目标一条补侧边栏与分页；
  - 运行 `pnpm ui:lock`。

  验证：`pnpm check`、`pnpm typecheck`、`pnpm test` 通过；第 2 组脚本的全部截图交设计师评审。
  完成：UPSTREAM 补 sidebar-menu、sidebar-core、pagination、checkbox、switch、select、combobox、menu-item、command-menu、radio-group、size-context，
  新增 label 一行（模板原有文件，此前未登记）；message-feedback、daily-claim-notice 已在 #569 补写。§4 触控目标补「行与列表」一条。
  截图在证据库 `add-ui-touch-targets/touch-targets/3fc0cd1f/`（对照 main 基线 `da9ad0b6/`），交设计师评审（待评审）。

## 5. 页面排查（一个 PR，依赖第 3 组，可与第 4 组并行）

逐项核对，结论写进 PR 描述（改了什么、为何不改）；每项附触屏截图。

- [x] 5.1 相邻小按钮间距小于 8（决策 5 规则 1、2）：
  - `plugins/studio/src/web/admin-studio-page.tsx:331`：`flex-wrap gap-1.5`，五个 sm 批量操作按钮；
  - `plugins/studio/src/web/ui/studio-view.tsx:931`：`flex-wrap gap-1.5`，sm 按钮；
  - `plugins/studio/src/web/ui/works-view.tsx:497`：`gap-1.5`，两个 compact 按钮，只在 md 以上显示，平板横屏会命中；
  - `apps/web/src/routes/app/$slug/billing.tsx:421-432`：Checkbox 与 Label 是兄弟元素，改成 Label 包住 Checkbox，否则整行不可点。

  前三处改 `pointer-coarse:gap-2`（已在第 3 组 PR #569 中按评审 R1 完成，本组只剩 billing.tsx 一处与复核）。复核命令：
  ```sh
  grep -rnE 'className="[^"]*\b(gap|gap-x|space-x)-(0|0\.5|1|1\.5|px)\b' apps/web/src plugins --include='*.tsx'
  ```
  再人工筛出含两个以上小号控件的行。
  验证：带 `-hit` 叠加的触屏截图中扩展区不盖住相邻按钮。
  完成：billing.tsx 改为 Label 包住 Checkbox（整行可点、触屏行高随 4.3 的 Label 规则）；复核命令的其余命中都是文字、徽标或 grid 堆叠，
  不含两个以上相邻小号控件；前三处在 PR #569 已改。touch-pages 每个触屏页面跑相交检查通过；截图与叠加图在证据库 `add-ui-touch-targets/pages/`。
- [x] 5.2 390 宽下一行放三个以上常规按钮的位置（2026-12-02 AST 扫描结果）：
  - `apps/web/src/routes/(auth)/accept-invitation.tsx:36`、`apps/web/src/routes/app/$slug/billing.tsx:299`：按钮在互斥的条件分支中，不会同时渲染，核对后不改；
  - `plugins/studio/src/web/gallery/work-page.tsx:176`：手机操作栏已按设计稿手写 44（`h-11` / `size-11`），核对 390 宽不折行；
  - `apps/web/src/features/ui-preview/sections-basic.tsx:94,103`、`sections-overlay.tsx:298`：`/dev/ui` 预览，`flex-wrap`，只截图；
  - `routes/admin/workspaces/$id.tsx:81` 等 `AdminPage` 的 actions 都是 sm，外观不变；
  - 13 处 DialogFooter / AlertDialogFooter 都不超过两个按钮。

  验证：以上页面的触屏截图无横向滚动、无意外折行。
  完成：核对结论不变，不改代码；截图 `gallery-work`、`admin-workspace`、`ui-button`、`ui-toast`（证据库 `pages/`）无横向滚动与意外折行。
- [x] 5.3 固定高度的顶部条与吸底操作栏：
  - `features/app-shell/sidebar-layout.tsx:162`：工作台顶部条 `h-14`，内含 SidebarTrigger、通知铃铛与 AppShellBar 放入的按钮；
  - `features/marketing/site-header.tsx:14`：营销页页头 `min-h-14`；
  - `features/ai/chat-page.tsx:102`、`plugins/agents/src/web/chat-page.tsx:201`：对话页标题行 `min-h-12`；
  - `features/admin/impersonation-banner.tsx:30`：sticky 横幅；
  - 吸底操作栏：`plugins/studio/src/web/ui/studio-view.tsx:600`、`plugins/admin-mcp/src/web/confirmation-page.tsx:304`、`plugins/agents/src/web/list-page.tsx:299`。

  验证：触屏截图中控件垂直居中、不被裁切，顶部条高度不变；有变化的写进 PR 交设计师判断。
  完成：工作台顶部条（56）、营销页页头、studio 吸底生成栏截图中控件居中、不裁切；对话页标题行的「全部对话」返回链接是自写的按钮样式链接
  （`features/ai/chat-page.tsx`、`plugins/agents/src/web/chat-page.tsx`，28 / 手机 36），按 5.4 同样处理为触屏 44，标题行在触屏上随之由 48 变为约 52；
  营销页页头随 5.8 的导航加高在手机上高约 16（设计师已定）。impersonation 横幅、admin-mcp 确认页、agents 列表吸底栏内都是常规或已手写 44 的按钮，按代码核对，未截图。
- [x] 5.4 页面中自写的 `<button>`（决策 4）：
  - `features/app-shell/sidebar-layout.tsx:311,402`：空间入口与账户入口，`ENTRY_BLOCK` 的 `py-1.5` 约 36 高。加 `pointer-coarse:min-h-11`，与侧边栏条目一致；
  - `features/notifications/bell.tsx:377`、`plugins/admin-mcp/src/web/api-tokens-page.tsx:584`：核对高度，不足 44 的加 `pointer-coarse:min-h-11`；
  - `features/deletion/deletion-section.tsx:90`、`features/notifications/center.tsx:146`：下划线文字按钮，属于 Non-Goals，只记录。

  验证：工作台手机抽屉截图中底部两个入口高 44。
  完成：两个入口实测 48（名称与说明两行），加 `pointer-coarse:min-h-11` 作下限，收起的图标栏保持 36；通知行（只有标题时约 41）加触屏下限 44；
  API 令牌期限分段按钮 32 → 触屏 `h-11`；两处下划线文字按钮只记录。
- [x] 5.5 页面层验证：`pnpm check`（含 `check:ui`）、`pnpm typecheck`、`pnpm test` 通过；插件全部启用与全部停用两种构建都通过（`pnpm build`）；第 2 组脚本截图交设计师评审。
  完成：`pnpm check`（含 `check:ui`，指纹无差异）、`pnpm typecheck` 17/17、`pnpm check:deps`、`pnpm test` 31/31 通过；插件全部启用的 `pnpm build` 通过
  （首页包 214947 B / 220000 B），全部停用用生成器（`create-project --plugins "" --ai text`）产出的副本 `pnpm build` 通过（213644 B）；
  touch-targets 与 touch-pages 共 85 项在本分支通过（含每个触屏页面的相交检查），截图交设计师看过。
- [x] 5.6 和输入框、选择器并排在同一行的按钮用常规尺寸，不用小号（设计师 2026-12-02 在 PR #569 评审中定的规则）：
  - 后台各筛选条的 Apply、Reset 改为常规尺寸（鼠标上 32 → 36，与 36 高输入框对齐；触屏上 44 对 44）；
  - 行内操作、表格行尾、分页、页头的小号按钮不在此列，保持小号；
  - 规则写进 `docs/design-system.md` 的按钮用法。

  验证：改动前后的桌面与触屏截图交设计师。
  完成：`DataTable` 筛选条的 Apply、Reset 去掉 `size="sm"`（全部后台列表生效），设计师看前后图通过（手机上 Reset 折到下一行可以接受）；
  设计师另定参数映射行「Remove mapping」（`admin-model-fallbacks.tsx`）同样改常规尺寸、变体不变；规则写进 §4 触控目标。
- [x] 5.7 滚动容器边缘的小号按钮（规则 3）：绝对定位的 `::after` 计入滚动容器的可滚动区域，小号按钮贴着 `overflow-auto` /
  `overflow-x-auto` 容器边缘时，触屏上会多出约 8px 滚动范围或滚动条。逐个列出这类容器（DataTable 外框、横向滚动的标签条与按钮条、
  对话与通知列表等），实测有无多出的滚动，有则给容器留出与扩展量相同的内边距（如 studio 预设条的 `pointer-coarse:py-2 pointer-coarse:-my-2`）。
  卡片 `overflow-hidden` 裁掉扩展区的情况一并记录（如 studio 作品卡片手机上「更多」按钮距右边缘 4px）。

  验证：清单、实测结果与处理方式写进 PR 描述，有改动的附触屏截图。
  完成：touch-pages 对每个触屏页面比较隐藏全部 `::after` 前后各滚动容器（含文档）的滚动尺寸，全部页面无多出的滚动（`*-scroll.json`），不改代码；
  容器清单与卡片裁切记录见 PR 描述。平板 820 宽作品卡片「…」按钮被卡片裁掉（栅格问题，鼠标设备同样）由设计师定方案，另开 PR。
- [x] 5.8 不是按钮或方案 A 未覆盖的小目标（设计师 2026-12-02 要求）：先列清单与实测高度交设计师，由设计师定哪些加高或扩大点击区域，不自行处理：
  - 文字链接形式的操作：登录页的 Forgot password?、Sign up（高度二十几像素）；
  - 导航链接：公开页页头的 Pricing、Blog、Guides，面包屑，后台在手机上折行排开的导航项（都不到 44 且排得很近）；
  - 推荐追问的药丸按钮（SuggestionChips，约 32 高）；
  - 对话中「Thought for … seconds」的展开按钮（28 高）。

  验证：清单（位置、实测高度、相邻间距）与触屏截图交设计师，设计师的决定记入本条。
  设计师决定（2026-12-02）：Forgot password? 只向下扩到 44（上方紧挨密码框）；Sign up 等认证页文字链接、面包屑只纵向扩到 44；
  推荐追问药丸、「Thought for」展开按钮扩到 44；页头导航链接触屏上内边距撑到 44（手机页头高约 16）；后台手机导航保持不动，
  作为已知例外写进 §4（以后改为抽屉，需先出设计稿）；另加两处：studio「Task details」纵向扩到 44，DataTable 行选择与全选复选框扩到 44×44。
  完成：以上全部实施，触屏相交检查通过；改动前后实测与截图见证据库 `pages/`。
  #576 评审留给本组的事项（2026-12-02，一并在 #577 完成）：
  - 对话输入区的紧凑模型选择器（`features/ai/model-picker.tsx`）外观 28 不变，触屏点击区域以触发器为中心扩到 44，与输入框、发送按钮相交检查通过；
    7 个模型时弹层向上展开、可滚动（截图 `chat-model-picker-mobile-*`）；
  - 对话页返回箭头实测 44×44（`chat-mobile-measure.json`）；多空间时抽屉顶部的空间切换为按钮、高 48（临时开启 `tenancy.multiTenant` 截图 `drawer-workspaces-mobile-*`）；
  - §4 写明复选框扩展区向左右各伸出约 14、横排带标签的复选框之间至少 16；`/dev/ui` 复选框一行改 `gap-x-4`（截图 `ui-choice-mobile-*`）；
  - 补「点 Label 文字只切换一次」「禁用时点整行不切换」两条行为断言；SidebarGroupAction / SidebarGroupActions 的触屏定位在注释中写出算式 8 + (44 − 24) / 2 = 18。
- [x] 5.9 补一张触屏下 Tabs 的截图（`segmentItem` 触屏 36，加内边距 44）；第 4 组先做时由第 4 组带上。截图一律用「拉高视口截整页」，
  不用 Playwright 的 `fullPage`（会关掉触屏模拟，见 3.6）。
  完成：`ui-tabs-mobile-{light,dark}[-hit].png`（证据库 `pages/`，本组截于第 4 组合并前，标签外观 36 依第 3 组 `segmentItem`）；第 4 组另有 `touch-targets/3fc0cd1f/tabs-mobile-*`。
- [x] 5.10 第 3 组没截到的位置补触屏截图（带 `-hit` 叠加图），设计师看过后才能归档本 change（6.4）：
  - studio 四处：批量操作（`admin-studio-page.tsx`）、结果操作与预设条（`studio-view.tsx`）、作品筛选与作品卡片（`works-view.tsx`）；
    预设条那一行触屏上加了 `py-2 -my-2` 与 `gap-2`，是否被明显撑高要单独给设计师看；
  - 定价页的月付 / 年付切换（需要有年付价格的目录夹具）；
  - 通知铃铛弹层在平板宽度（md 以上）触屏下的样子。

  完成：设计师 2026-12-02 看过：studio 后台批量操作、生成页预设条与结果操作（预设条一行未被撑高）、定价页切换、通知弹层平板均通过；
  作品卡片在平板宽度的问题另开 PR（#574，见下一段）。截图在证据库 `pages/`。

  第 5 组发现（单独 PR，不对应新编号）：作品卡片在 820 宽（带侧边栏三列、卡片 156）时「…」被卡片裁掉、日期折成三行，鼠标设备同样存在。
  按设计师 2026-12-02 决定改为 lg 起 3 列、xl 起 4 列，日期在按钮行上方单独一行，「…」固定在右侧；
  820 与 1280 宽、鼠标与触屏的前后截图在证据库 `add-ui-touch-targets/works-card/`。

## 6. 发布与衍生项目（协调者，合并后，不提前勾选）

- [x] 6.1 写升级说明（design「升级说明的判断」）：`breaking: false`，「必须执行的动作」写「无」，概要与行为变化写明触屏外观变化、鼠标设备不变、两个 grep 命令与需要截图的页面。
  单独发布为 PATCH；与 `add-ui-scale-rules` 第 3 或第 5 组同版本发布时随之为 MINOR。验证：`node scripts/template-release.mjs check --version <版本>` 通过，索引行存在。
  （已起草：`docs/upgrades/add-ui-touch-targets-draft.md`，发版准备时已并入 `docs/upgrades/0.12.0.md` 并删除草稿；另写明鼠标设备上唯一的例外（筛选条 Apply / Reset 与 Remove mapping 32 → 36）
  与收尾 PR 新导出的 `touchHitClass`、`touchHitYClass`。版本号、日期与 `template-release.mjs check` 由协调者发版时完成。）
- [x] 6.2 main 的 Deploy staging 成功后打模板 tag，通知衍生项目
  （发版部分已完成：随 `add-ui-scale-rules` 同版本发布为 MINOR，`template-v0.12.0` 打在 main `fbd2341a`（2026-12-03），Deploy staging（run 46929702842）success。通知衍生项目由协调者另行安排。）
- [ ] 6.3 xuanxue-saas 同步时，用第 2 组的方式截手机关键页（首页、工具页表单、个人档案页、登录、工作台手机抽屉与账户菜单、对话页），浅色与深色，交设计师看。product-res 在同步到本版本时同样处理（配置页、类目列表与报告页、登录、工作台抽屉），并决定 7 处 `SelectTrigger className="h-8"` 是否加 `pointer-coarse:h-8`〔在各自仓库执行〕
  （未完成，归档时保留未勾：在衍生项目同步到 0.12.0 时执行，由协调者另行安排；升级说明「验证」第 3 条已列出两个项目要截的页面，「可选动作」第 3 条写明 product-res 的 7 处 `SelectTrigger`。）
- [x] 6.4 第 3 至 5 组全部合并后归档本 change，规格同步到主 specs
  （2026-12-03 完成：第 3 至 5 组均已合并；规格已同步到 `openspec/specs/design-system/spec.md`（新增三条触屏要求）。6.3 在衍生项目执行，带未勾项归档。）
