---
version: <待定>
previous: <待定>
date: <YYYY-MM-DD>
breaking: true
---

<!--
升级说明草稿（add-brand-contrast-check 任务 3.2）。版本号、previous 与日期由协调者发版时确定，
并入 docs/upgrades/<version>.md，同时在 docs/upgrades/README.md 索引表顶部加一行：
| <version> | <YYYY-MM-DD> | MINOR | 是 | [<version>](<version>.md) |
「必须执行的动作」非空，按 docs/upgrades/README.md 的规则 breaking 为 true、级别为 MINOR。
-->

## 概要

**品牌层对比度检查**（OpenSpec `add-brand-contrast-check`）

`pnpm check:ui` 新增 `brand.css` 对比度检查：把项目的 `apps/web/src/styles/brand.css` 与基线、当前主题预设
（`template.config.ts` 的 `ui.preset`）合并，按全局与每个站点的浅色、深色逐一检查与主题预设测试相同的对比度组合
（正文 ≥ 4.5:1，焦点环与控件 ≥ 3:1）。此前 brand.css 只靠人工核对，试算发现两个衍生项目都有漏掉的不达标项。

1. **检查范围**：`:root`（或 `html`）、`.dark`，以及 `[data-site]`、`[data-site="x"]` 与它们的深色写法
   （`.dark` 写在前后都可以）；规则可以写在 `@layer`、`@supports`、`@media screen` / `@media not print` 中。
   取值按浏览器的层叠合并：基线与预设在 `base` 层，brand.css 未分层的规则优先，`@layer` 按层的顺序参与，同层按选择器优先级与源码顺序。
   有具名站点时，`[data-site]` 通用规则只并入具名站点检查。
   - 作用于根元素但无法归入范围的覆盖**会失败**：如 `:root[data-theme="dark"]`、`body`、`@media (prefers-color-scheme: dark)` 或
     `@media (min-width: …)` 中的 `:root`。深色只用 `.dark`；确实需要保留时按报告登记例外（范围为 `apps/web/src/styles/brand.css`）。
   - `:is()` / `:where()` 按参数展开（`:where()` 优先级为 0）；`@layer` 的子层排在父层自身声明之前。
   - brand.css 中同一仓库内相对路径的 `@import` 会被顺着读取（递归，最多 8 层），导入时的条件当作外层条件：
     `@import "x.css" print` 只列入摘要，`layer(x)` 按层 x 参与层叠，其他媒体条件按上面的规则归类；被导入文件内部的
     `@media print` 等照常处理。报告写明规则来自哪个文件（相对仓库根），被导入文件中的失败以该文件路径为范围登记例外。
     外部地址、绝对路径、仓库之外（含经符号链接指向仓库之外）或读不到的文件、超过 1 MB 的文件、循环导入**会失败**：
     把覆盖直接写进 brand.css，或按报告登记例外。
   - 局部作用域（如 `.bg-inverse`、`[data-surface]`、带后代选择器的规则）、`@media print` 与 `:lang()` 规则不检查，列在输出的摘要中；
     不带 `:root` 的类或属性选择器覆盖了检查用到的颜色变量时输出警告（不影响结果），提示它们若挂在 `html` 上做主题切换应改写。
2. **失败输出**：范围、组合、两侧变量、当前比值（截断到两位小数）与阈值，例如
   `global light  muted-foreground / background：--muted-foreground 对 --background = 3.36:1，阈值 4.5:1`；
   无法解析的颜色值（如 `light-dark()`）报出变量名与取值。支持 3、4、6、8 位 hex，`rgb()` / `rgba()` / `hsl()` / `hsla()`，
   `oklch()` / `oklab()`（含百分比与 alpha），`var()` 默认值与 `color-mix()`；半透明背景叠在该范围的 `--background` 上计算。
3. **例外**：项目在自有的 `scripts/check-ui.allow.local.json` 新增顶层键 `brandContrast`，每条写 `scope`（报告中的范围，
   `*` 表示所有范围；「无法解析」须写具体范围；文件类范围写仓库相对路径，如 `apps/web/src/styles/brand.css`，`brand.css` 也按同义接受）、
   `check`（报告中的组合名）、非空 `reason`，以及选填的 `floor`（登记时报告的比值）。
   登记了 `floor` 后，比值降到 `floor` 以下仍会失败；通过时输出每条例外对应的当前比值。不再匹配任何失败的例外会让检查失败并提示删除，
   清单只减不增。模板自身的 `check-ui.allow.json` 不登记此键。
4. **共享组合**：对比度计算与检查组合从 `packages/ui/test/presets.test.ts` 移到 `packages/ui/tools/contrast.mjs`，
   预设测试与本检查同源。删除了过时的「Badge gray / `--accent`」一组（组件早已改用 `--neutral-fill`，
   由「灰色实心 Badge」一组覆盖），否则会对衍生项目误报。
5. **文档**：`docs/design-system.md` §3.3、§9.1、§9.2 第 1 步改为「改色后运行 `pnpm check:ui`」，并说明例外登记与修色确认。
   brand.css 文件头的注释归项目所有，模板不改，项目可自行把「改色后请检查对比度」改为运行 `pnpm check:ui`。

## 必须执行的动作

1. 在同步分支运行 `pnpm check:ui`。对比度检查失败时，把输出原样写进同步报告。
2. 为报告中的每一项在 `scripts/check-ui.allow.local.json` 的 `brandContrast` 登记例外，`reason` 写
   「待使用者决定是否修色（同步 <版本> 时登记）」，`floor` 写报告中的当前比值，让同步 PR 保持绿色；已有明确理由的项
   （如焦点环外移 2px、与按钮之间露出页面底色）写实际原因。同一组合在所有站点都失败时可用 `"scope": "*"` 合并为一条，
   `floor` 取各范围中最低的比值。报告中「无法归入范围」的项优先改写成支持的写法。
3. 把修色清单（例外列表）交给使用者。修色属于改变视觉方向（`docs/design-system.md` §8.2），由使用者确认后
   在项目中另开 PR 修改 brand.css，同时删除对应例外。

## 配置变更

- `scripts/check-ui.allow.local.json` 新增可选顶层键 `brandContrast`（项目自有文件；模板的 `check-ui.mjs` 忽略此键）。
- 根 `package.json` 的 `check:ui` 串入 `node scripts/check-brand-contrast.mjs` 与 `scripts/check-brand-contrast.test.mjs`。
  如需临时停用，把 `check:ui` 还原为上一版本的写法即可。

## 数据库变更

无

## 部署顺序

无。只影响本地与 CI 的检查，不影响构建产物与线上行为。

## 验证

1. `pnpm check:ui` 通过；对比度检查输出「brand.css 对比度检查通过：预设 …，N 个范围（…），共 … 组，已登记例外 X 条（放行 Y 处）」，
   并列出每条例外的当前比值。
2. 登记例外数与同步报告中列出的修色清单一致。

**预期结果**（2026-12-02 用本检查的规则对本机副本只读试算，未修改项目；比值为截断显示值）：

| 项目 / 范围 | 不达标组合（当前比值 / 阈值） | 处理建议 |
|---|---|---|
| xuanxue-saas（main d3ead4b3，模板 0.11.1，`ui.preset: 'neutral'`）全局 `:root` / `.dark` | 无 | — |
| xuanxue-saas `site=east`、`site=west` 浅色 | 焦点环 / 主按钮 1.00 / 3 | 焦点环与主按钮同为墨色，焦点环外移 2px、与按钮之间露出页面底色，可写明原因登记例外 |
| xuanxue-saas `site=east`、`site=west` 深色 | 焦点环 / 主按钮 1.00 / 3；Switch 滑块 / 开启轨道 1.17 / 3 | 焦点环同上。**Switch 是真问题**：`--fluid-accent` 指向近白的 `--primary`，`--switch-thumb-on` 仍为白色；需在深色中改滑块色（token 修改，由使用者确认），项目不用 Switch 时可登记例外 |
| product-res（main bac5475，模板 0.7.2，`ui.preset: 'neutral'`）`global light`，12 组 | `--muted-foreground` 对背景 3.36、对 muted 3.08、对 surface-5 / surface-7 3.36、占位文字 3.07；主按钮文字 4.10；`--destructive` 文字 3.26、按钮 2.89 / 悬停 2.72、Alert 2.97；焦点环 / 背景 2.98；焦点环 / 主按钮 1.37 | Ant Design 默认色板在 WCAG AA 下的已知不足，都是真问题，交使用者决定修色 |
| product-res `global dark`，1 组 | 焦点环 / 主按钮 1.50 / 3 | `--focus-ring` 指向与主按钮同色系的 `--fluid-accent` |

- xuanxue-saas 每个站点 3 处（浅色 1、深色 2），共 6 处；`brand.css` 导入的 `chart-print.css` 被顺着读取，其中只有 `@media print`
  下的 `.chart-frame` 覆盖，列入摘要、不报失败；摘要另有 `.bg-inverse` 覆盖 `--primary`、`--primary-foreground`、`--accent-ink` 的警告（局部反色块，人工核对即可）；product-res 共 13 处。product-res 当前停在 0.7.2，
  影响推迟到它同步到本版本时。
- 设计阶段的试算还列出「Badge gray」一组（east 2.37、west 3.52），那是预设测试的过时组合，本版本已删除，不会出现。

## 回滚

还原根 `package.json` 的 `check:ui` 一行即可停用检查；`packages/ui/tools/contrast.mjs`、检查脚本与测试可以保留。
项目已登记的 `brandContrast` 例外在停用后不再被读取，无需删除。

## 已知问题

- 检查按大括号与正则解析 CSS；嵌套在根元素选择器中的 CSS 嵌套规则不支持（报失败），嵌套在局部选择器中的规则列在摘要中。
- 只检查组件实际使用的组合（与主题预设测试相同）；局部作用域的覆盖需人工核对。
