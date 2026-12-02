## Context

- `presets.test.ts` 已实现 CSS 变量解析：`var()`、`#hex`、`rgb()`、`oklch()`、`color-mix(in oklab|srgb)`、半透明叠加、WCAG 相对亮度，
  以及 `checks(vars, mode)` 中约 40 组组合，与 Button、Alert、Badge、Switch 等组件实际用的类名对应。
- brand.css 不分层，覆盖基线与预设（都在 `@layer base`）。衍生项目里有三种写法：
  - 单站：`:root` / `.dark`（product-res）；
  - 多站：`:root[data-site]`、`:root[data-site="east"]`、`:root.dark[data-site]`，深色规则包在 `@media not print { … }` 里（xuanxue-saas）；
  - 模板示例的写法：`:root[data-site="docs"].dark`。
- `scripts/check-ui.mjs` 读取 `check-ui.allow.json` 与项目的 `check-ui.allow.local.json`，只遍历 `exceptions` 与 `pendingReplacement` 两个键，
  会忽略其他顶层键。

## Goals / Non-Goals

**Goals:**

- 模板空的 brand.css 通过；任一不达标的品牌色让 `pnpm check:ui` 失败，并给出可读的提示。
- 衍生项目能用例外清单暂时放行，把修色留给使用者决定，同时不让例外清单越积越多。

**Non-Goals:**

- 不检查 brand.css 中局部作用域的覆盖（如 `.bg-inverse`、`[data-surface]`）、`@media print` 和 `:lang()` 规则；这些规则只列在通过时的摘要中。
- 不改变阈值，也不新增检查组合。组合清单仍以组件实际用法为准，随组件变化在共享模块里维护。
- 不修改任何衍生项目的 brand.css。

## Decisions

### 1. 共享模块放在 `packages/ui/tools/contrast.mjs`

- 用纯 JS 加 JSDoc 类型：预设测试（vitest）与 Node 脚本都能直接导入，不依赖 Node 的 TypeScript 去类型支持（仓库要求 Node ≥ 22）。
- 导出 `parse`、`contrast`、`over`、`mixOklab`、`mixSrgb`、`block`、`checks`。`checks` 返回的每一组带上两侧的变量名，用于报错。
- 不放 `src/`：避免进入组件包的公开入口与 `components.lock.json`。不放 `scripts/`：避免组件包反向依赖仓库脚本。
- 备选方案：复制一份逻辑到脚本里。否决原因是两份逻辑会漂移，「Badge gray」就是现成的例子。
- 任务 1.1 需确认 `pnpm check:deps` 是否允许 `scripts/` 以相对路径导入 `packages/ui/tools/`。
  不允许时，改为在 `packages/ui/package.json` 增加 `./tools/contrast` 导出，经包名导入。

### 2. 取值合并与检查范围

- 预设：用正则从 `template.config.ts` 读取 `ui.preset`，缺省为 `neutral`。
- 浅色 = 基线 `:root` → 预设 `:root[data-preset=…]` → brand.css 的浅色规则。
  深色 = 浅色 → 基线 `.dark` → 预设深色 → brand.css 的深色规则。
  这与层叠一致：brand.css 的 `:root` 值在深色下同样生效。
- brand.css 的规则按选择器归一化后归入范围：

  | 选择器 | 归入 |
  |---|---|
  | `:root` | 全局浅色 |
  | `.dark`、`:root.dark` | 全局深色 |
  | `:root[data-site]` | 每个站点的浅色（先于具名站点） |
  | `:root[data-site].dark`、`:root.dark[data-site]` | 每个站点的深色 |
  | `:root[data-site="x"]` | 站点 x 的浅色 |
  | `:root[data-site="x"].dark`、`:root.dark[data-site="x"]` | 站点 x 的深色 |

  - 站点名从具名选择器收集；没有具名站点但出现了 `:root[data-site]` 时，作为一个匿名站点检查。
  - 选择器列表（逗号分隔）逐项归入。
  - `@media not print`、`@media screen` 内的规则视为屏幕生效；`@media print` 与其他媒体查询内的规则不检查。
- 每个站点检查前先合并全局值，相当于「全局 → 站点」。

### 3. 报告格式

```
brand.css 对比度检查失败（3 处）：
  - site=east dark  焦点环 / 主按钮：--focus-ring 对 --primary = 1.00:1，阈值 3:1
  - global light   muted-foreground / background：--muted-foreground 对 --background = 3.36:1，阈值 4.5:1
  - global light   无法解析 --brand-x 的取值「light-dark(#fff, #000)」
登记例外：scripts/check-ui.allow.local.json 的 brandContrast（范围、对名、原因）
```

通过时输出检查了几个范围、几组，以及未检查的局部规则选择器。

### 4. 例外清单

```json
{
  "brandContrast": [
    { "scope": "site=east dark", "check": "焦点环 / 主按钮", "reason": "焦点环外移 2px，与按钮之间露出页面底色" }
  ]
}
```

- 放在项目自有的 `check-ui.allow.local.json` 的新顶层键中。现有 `readAllowList` 会忽略这个键，因此不必修改 `check-ui.mjs`。
- `scope` 支持 `*`，表示该组在所有范围放行。
- 不再匹配任何失败的例外会被报出（「已达标，请删除例外」），让清单只减不增。
- 模板自身的 `check-ui.allow.json` 不设此键，模板品牌层永远为空。

### 5. 运行位置

- 根 `package.json` 的 `check:ui` 改为：先运行 `node scripts/check-ui.mjs`，再运行 `node scripts/check-brand-contrast.mjs`，
  最后运行 `node --test`，同时跑 `scripts/check-ui.test.mjs` 与新增的 `scripts/check-brand-contrast.test.mjs`。
- 不改 `check` 一行，它已经调用 `pnpm check:ui`。

## 衍生项目的影响

2026-12-02 用 `presets.test.ts` 的现行组合与决策 2 的合并规则，只读地试算了本机副本，没有修改它们：

- xuanxue-saas：`main` d3ead4b3，比 origin 落后 2 个提交，模板 0.11.1，`ui.preset: 'neutral'`；
- product-res：`main` bac5475，模板 0.7.2，`ui.preset: 'neutral'`。

| 项目 / 范围 | 不达标组合（当前比值 / 阈值） | 判断 |
|---|---|---|
| xuanxue 全局 `:root` / `.dark` | 无 | — |
| xuanxue east、west 浅色 | 焦点环 / 主按钮 1.00 / 3；Badge gray 2.37（east）、3.52（west）/ 4.5 | 焦点环与主按钮同为墨色。项目注释说明焦点环外移 2px、与按钮之间露出页面底色，属于可说明的例外。Badge gray 是测试中的过时组合，决策 1 修正后消失 |
| xuanxue east、west 深色 | 焦点环 / 主按钮 1.00 / 3；Switch 滑块 / 开启轨道 1.18 / 3；Badge gray（同上，会消失） | **Switch 是真问题**：`--fluid-accent` 指向近白的 `--primary`，`--switch-thumb-on` 仍为白色。需在 `.dark` 中改滑块色（token 修改，由使用者确认），或在项目不用 Switch 时登记例外 |
| product-res 浅色 | `--muted-foreground` 对背景 3.36、对 muted 3.08，对 surface-5/7 3.36；主按钮文字 4.10；`--destructive` 文字 3.27，按钮 2.90 / 悬停 2.72，Alert 2.98；焦点环 / 背景 2.99，焦点环 / 主按钮 1.37；占位文字 3.08 | Ant Design 默认色板在 WCAG AA 下的已知不足，都是真问题 |
| product-res 深色 | 焦点环 / 主按钮 1.50 / 3 | `--focus-ring` 指向与主按钮同色系的 `--fluid-accent` |

- **CI 会变红**：两个项目同步到含本检查的版本后，`pnpm check:ui` 都会失败。
- **同步时的处理**（写进升级说明）：
  1. 在同步分支运行 `pnpm check:ui`，把报告原样写进同步报告；
  2. 默认为每一项登记例外，`reason` 写「待使用者决定是否修色（同步 <版本> 时登记）」，让同步 PR 保持绿色；
  3. 把修色清单交给使用者。修色属于改变视觉方向（§8.2），由使用者确认后在项目中另开 PR 修改 brand.css，同时删除对应例外。
- product-res 当前停在 0.7.2，到达本版本前还有多次同步，影响推迟到它同步时。

## Risks / Trade-offs

- [正则解析 CSS，遇到复杂写法（嵌套、`@layer` 包裹的 brand 规则）可能误判] → 检查只处理上表列出的选择器；
  其他规则列在摘要里而不是静默忽略。测试夹具覆盖 xuanxue 的 `@media not print` 与 `:root.dark[data-site]` 写法。
- [组合清单与组件实际用法漂移] → 清单只在共享模块维护，预设测试与项目检查同源。组件改用新 token 时须同步修改清单（写进 UPSTREAM.md 统一适配规则）。
- [衍生项目大量登记例外后不再处理] → 例外必须写原因；同步报告列出例外数量，作为使用者的待办。

## Migration Plan

一个 PR，随下一个 MINOR 发布（需要动作：是）。回滚：还原 `check:ui` 一行即可停用检查，共享模块与测试可以保留。

## 章节占用

只改 `docs/design-system.md` §3.3 的对比度一句、§9.1 表与 §9.2 第 1 步，与另外三个 change 的章节不重叠。
