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

- 预设：像 `scripts/plugins/plugins.mjs` 一样直接导入 `template.config.ts`，读取配置对象的 `ui.preset`；
  未设置时为 `neutral`，取值不在四个预设内或配置无法导入时报错，不静默回退（第 1 轮评审 S4）。
- 取值按浏览器的层叠规则合并（第 1 轮评审 M1）：
  - 基线 `:root`、`.dark` 与预设 `:root[data-preset=…]`、`:root[data-preset=…].dark` 都在 `base` 层；
  - brand.css 的规则：未分层的优先于分层的；`@layer` 中的规则按 CSS Cascade Layers 的顺序参与（tailwind 先声明
    `theme, base, components, utilities`，brand.css 新声明的层排在其后，写进 `base` 层的规则与基线同层比较优先级；
    子层排在父层自身声明之前并留在父层的位置上，如 `base.x` 在 `base` 之前，第 2 轮评审 S-a）；
  - 同层内按选择器优先级、再按源码顺序；`!important` 在普通声明之后，层的顺序反转。
  - 因此 brand.css 的 `:root` 值在深色下同样生效，`:root[data-site="x"]`（0,2,0）在深色下胜过全局 `.dark`（0,1,0）。
- brand.css 中声明了自定义属性的规则按选择器归一化后归入范围（`html` 与 `:root` 等价；`:is()` / `:where()` 按参数逐项展开，
  各项都归入范围时取覆盖其余各项的那一项，优先级按原选择器计算，`:where()` 计 0；根元素与其他元素混写或无法确定范围时失败，
  第 2 轮评审 M1a）：

  | 选择器 | 归入 |
  |---|---|
  | `:root` | 全局浅色 |
  | `.dark`、`:root.dark` | 全局深色 |
  | `:root[data-site]` | 每个站点的浅色 |
  | `:root[data-site].dark`、`:root.dark[data-site]` | 每个站点的深色 |
  | `:root[data-site="x"]` | 站点 x 的浅色 |
  | `:root[data-site="x"].dark`、`:root.dark[data-site="x"]` | 站点 x 的深色 |

  - 站点名从具名选择器收集。**只要有具名站点，`[data-site]` 通用规则就只并入每个具名站点检查**；
    在 `html-attributes.ts` 中配置了、但 brand.css 没有具名覆盖的站点不会单独成为一个范围（第 1 轮评审 S5）。
    没有具名站点但出现了 `:root[data-site]` 时，作为一个匿名站点检查。
  - 选择器列表（逗号分隔，括号内的逗号不拆）逐项归入。
  - 外层 at-rule：`@supports`、`@layer` 与 `@media screen`、`@media not print`、`@media all` 视为生效。
- 无法归入范围的规则分两类：
  - **局部或条件生效，只列入摘要**：带后代等组合符或不作用于根元素的选择器（`.bg-inverse`、`[data-surface]`）、
    `:lang()`、`@media print`、`@scope`，以及嵌套在局部选择器中的规则。
  - **检查失败**：作用于根元素（`:root`、`html`、`body`）但带不认识的条件（如 `:root[data-theme="dark"]`、`:root:not(.dark)`），
    写在其他条件 at-rule 中的根元素规则（`@media (prefers-color-scheme: dark)`、`@media (min-width: …)`、`@container`），
    以及嵌套在根元素选择器中的 CSS 嵌套规则。报告提示改写成支持的写法，或按 `apps/web/src/styles/brand.css` 范围登记例外。
- `@import`（第 2 轮评审 M1b；PR #557 合并后按评审建议改为顺着读取）：
  - 同一仓库内的相对路径（`"./x.css"`、`url(./x.css)`、不带 `./` 的相对写法，可带 `layer(…)`、`supports(…)` 与媒体条件）
    顺着读取，递归处理被导入文件中的 `@import`（相对该文件所在目录），最多 8 层。被导入文件的规则排在导入语句的位置上参与层叠。
  - 导入时的条件作为外层上下文：媒体条件按上面的 at-rule 规则分类（`print` 整个文件只进摘要，与 `@media print` 一致；
    `screen`、`not print` 照常检查；`(min-width: …)` 等无法归入范围的报失败）；`layer(x)` 按层 x 处理（写在已分层文件中时为子层），
    不带名字的 `layer` 为匿名层；`supports(…)` 视为生效。被导入文件内部的 `@media print` 等仍按上面的规则处理。
  - 外部 URL（`http(s):`、`//`、`data:`）、绝对路径、越出仓库根（目标与仓库根都先取真实路径再比较，仓库内的符号链接
    指向仓库之外同样算越界）、读不到的文件、超过 1 MB 的文件、循环导入、超过层数的导入，
    以及写在其他规则之后（浏览器会忽略）的 `@import` 报失败，范围为写这条 `@import` 的文件，组合名为该语句；
    提示把覆盖写进 brand.css 或登记例外。
  - 报告写明规则来自哪个文件（相对仓库根）：被导入文件中无法归入范围的规则，范围为该文件，例外的 `scope` 写该文件；
    摘要中的规则带文件前缀；对比度失败的两侧变量取自被导入文件时注明「取自 <文件>」。通过时列出顺着读取的文件。
- 不带组合符的类或属性选择器（如 `.theme-warm`、`[data-theme="dark"]`）按局部规则列入摘要；若它们覆盖了检查读取的颜色变量
  （含 `var()` 间接引用），输出警告，写明这些规则没有被检查，警告不让命令失败（第 2 轮评审 S-b）。
- 每个站点检查前先合并全局值，相当于「全局 → 站点」。
- 半透明的背景（如深色下的玻璃态卡片）先叠在该范围的 `--background` 上再计算，而不是叠在白色上（第 1 轮评审 S2）。
- 颜色解析支持 3、4、6、8 位 hex，`rgb()` / `rgba()` / `hsl()` / `hsla()` 的现代与逗号写法，`oklch()` / `oklab()` 的百分比与 alpha，
  `var()` 的默认值与 `color-mix(in oklab|srgb, …)`；其他写法报「无法解析」，不跳过（第 1 轮评审 S1）。

### 3. 报告格式

```
brand.css 对比度检查失败（3 处）：
  - site=east dark  焦点环 / 主按钮：--focus-ring 对 --primary = 1.00:1，阈值 3:1
  - global light   muted-foreground / background：--muted-foreground 对 --background = 3.36:1，阈值 4.5:1
  - global light   无法解析 --brand-x 的取值「light-dark(#fff, #000)」
  - apps/web/src/styles/brand.css  无法归入范围 :root[data-theme="dark"]（覆盖 --foreground）：根元素上的条件 [data-theme="dark"] 无法归入范围；改写为 …，或登记例外
登记例外：scripts/check-ui.allow.local.json 的 brandContrast（范围 scope、对名 check、原因 reason，选填 floor 为登记时的比值；scope 可写 *）
```

- 比值截断到两位小数显示（不四舍五入），避免出现「3.00:1 却不达标」。
- 通过时输出检查了几个范围、几组、已登记例外与放行数，列出每条例外对应的当前比值，以及未检查的局部或条件规则。

### 4. 例外清单

```json
{
  "brandContrast": [
    { "scope": "site=east dark", "check": "焦点环 / 主按钮", "reason": "焦点环外移 2px，与按钮之间露出页面底色", "floor": 1.0 }
  ]
}
```

- 放在项目自有的 `check-ui.allow.local.json` 的新顶层键中。现有 `readAllowList` 会忽略这个键，因此不必修改 `check-ui.mjs`。
- `scope` 支持 `*`，表示该组在所有范围放行；「无法解析 --x」的例外必须写具体范围。
- 文件类范围（`@import` 与无法归入范围的规则）统一写仓库相对路径：brand.css 自身为 `apps/web/src/styles/brand.css`，被导入文件为其路径。
  旧写法 `brand.css` 读取时与 `apps/web/src/styles/brand.css` 同义，保持兼容。
- 选填 `floor`：登记时报告的比值（第 1 轮评审 S3）。当前比值低于 `floor` 时仍报错，防止例外掩盖进一步变差的颜色；
  比值显示为截断值，登记显示值不会误报。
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

- [按大括号与正则解析 CSS，遇到复杂写法可能误判] → `@layer`、`@supports` 按层叠规则计入；作用于根元素但无法归入范围的写法
  直接失败，只有确实局部或条件生效的规则列入摘要，不会让浏览器中同样生效的覆盖静默通过。
  测试夹具覆盖 xuanxue 的 `@media not print` 与 `:root.dark[data-site]` 写法，以及评审列出的 `@layer`、`@supports`、`html.dark`、
  `[data-theme]`、`prefers-color-scheme` 写法。
- [组合清单与组件实际用法漂移] → 清单只在共享模块维护，预设测试与项目检查同源。组件改用新 token 时须同步修改清单（写进 UPSTREAM.md 统一适配规则）。
- [衍生项目大量登记例外后不再处理] → 例外必须写原因；同步报告列出例外数量，作为使用者的待办。

## Migration Plan

一个 PR，随下一个 MINOR 发布（需要动作：是）。回滚：还原 `check:ui` 一行即可停用检查，共享模块与测试可以保留。

## 章节占用

只改 `docs/design-system.md` §3.3 的对比度一句、§9.1 表与 §9.2 第 1 步，与另外三个 change 的章节不重叠。
