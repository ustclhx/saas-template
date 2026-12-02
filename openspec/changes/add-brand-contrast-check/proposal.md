## Why

模板的四个主题预设由 `packages/ui/test/presets.test.ts` 断言对比度（正文 ≥ 4.5:1，焦点环对背景、对主按钮 ≥ 3:1，共约 40 组）。
衍生项目的 `apps/web/src/styles/brand.css` 改色最多，却只靠人工核对。设计师 bot 2026-12-02 提出第 7 项，使用者当天同意：
把同一组断言做成检查，并入 `pnpm check:ui`。

2026-12-02 用这组断言只读地试算了两个衍生项目的 brand.css（细节见 design.md「衍生项目的影响」）：

- product-res 浅色有 12 组不达标，例如 `--muted-foreground` #8c8c8c 对白底 3.36:1；
- xuanxue-saas 两个站点在深色下，开关的白色滑块落在近白轨道上，只有 1.18:1。

人工核对确实漏掉了这些问题。同时发现预设测试中的「Badge gray」一组仍按 `--accent` 计算，
而组件早已改用 `--neutral-fill`，这一组需要先修正，否则会对衍生项目误报。

本项不需要设计稿，**现在就可以做**。

## What Changes

- 把对比度计算与检查组合从测试文件中抽出，作为预设测试与新检查共用的纯 JS 模块。
- 删除过时的「Badge gray / --accent」一组（组件用 `--neutral-fill`，另有「灰色实心 Badge」一组覆盖）。
- 新增 brand.css 对比度检查，并入 `pnpm check:ui`：
  - 取值按「基线 → 当前预设 → brand.css」的层叠顺序合并；
  - 检查范围：`:root`、`.dark`，以及每个 `:root[data-site="…"]`（含其 `.dark` 写法与 `:root[data-site]`）；
  - 不达标时输出范围、明暗、对名、两侧变量、当前比值与阈值；
  - 无法解析的颜色值同样报出变量名，不静默跳过。
- 项目可在自有的 `scripts/check-ui.allow.local.json` 中登记对比度例外（范围、对名、原因）。不再匹配任何失败的例外会被报出，提示删除。
- 文档：设计规范 §3.3 与 §9.2 第 1 步改为「运行 `pnpm check:ui`」；brand.css 注释由各项目自行维护，模板不改。
- 升级说明（MINOR，**需要动作**）：衍生项目同步后若有不达标项，CI 会变红，需要修色或登记例外。修色属于改变视觉方向，由使用者确认。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `design-system`：新增「品牌层对比度检查」，与现有「主题预设」要求的对比度阈值一致。

## Impact

- 代码：`packages/ui` 新增共享对比度模块，`presets.test.ts` 改为引用它；新增 `scripts/check-brand-contrast.mjs` 与测试；
  根 `package.json` 的 `check:ui` 一行（不动 `check` 一行，避免与进行中的 add-growth-autoprovision 冲突）。
- 文档：`docs/design-system.md` §3.3、§9.1 归属表（项目例外清单新增一段）、§9.2；升级说明。
- 衍生项目：同步后首次运行可能失败。按本机副本试算，xuanxue-saas 每个站点 1–2 组，product-res 浅色 12 组、深色 1 组。
  处理办法见 design.md。
- 与 `add-ui-scale-rules` 不冲突：本 change 不修改 `scripts/check-ui.mjs` 与 `scripts/check-ui.test.mjs`，测试放在独立文件，两者可并行。
