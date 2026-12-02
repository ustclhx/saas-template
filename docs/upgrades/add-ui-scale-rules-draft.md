---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!--
升级说明草稿（add-ui-scale-rules 任务 7.1）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。「必须执行的动作」非空，按 README 的规则 breaking 为 true、级别为 MINOR。
`scripts/check-ui.mjs` 的 `RULE_SINCE` 两条规则暂记 0.12.0；实际版本号不同时，发版前同时改 `RULE_SINCE` 与本文中的版本号。
-->

## 概要

MINOR。**字号阶梯与间距阶梯检查**（OpenSpec `add-ui-scale-rules`）。

1. **新规则 `native-font-size`**：`pnpm check:ui` 不再接受 Tailwind 原生字号类 `text-xs`、`text-sm`、`text-base`、`text-lg`、
   `text-xl`、`text-2xl` 至 `text-9xl`（含变体前缀与 `/行高` 后缀，类名写在模板字符串或 `cn()` 参数中也会被找出）。
   页面只用 [设计规范 §3.2](../design-system.md#32-token-清单) 的九个字号角色类，报错信息列出可用角色，并指向 §3.2 的原生字号 → 角色对照表。
2. **新规则 `off-scale-spacing`**：`p*`、`m*`、`gap*`、`space-x/y-*` 的数值档（含方向变体、负值与变体前缀）只能用
   [§3.4 间距阶梯](../design-system.md#34-间距阶梯) 的 13 档：`0`、`px`、`0.5`、`1`、`1.5`、`2`、`3`、`4`、`6`、`8`、`12`、`16`、`24`。
   报错时列出允许的档位与相邻档。方括号任意值仍归 `arbitrary-class`。
3. **`arbitrary-class` 的新边界**：Tailwind v4 的变量简写 `-( … )`（末尾带 `!` 的写法同样）现在也按任意值检查。
   只有括号里恰好是一个变量名，且该变量在 `packages/ui/src/styles/globals.css` 或 `apps/web/src/styles/brand.css` 的根范围
   （`:root`、`.dark`、`:root[data-site]` 及其深色）中声明过时放行，如 `z-(--z-sticky)`；即使变量已声明，间距类与
   `text-(--fs-*)`、`leading-(--lh-*)` 等字号、行高变量也一律报错。项目在 brand.css 根范围中新声明的变量可用于非间距、非字号类，
   这是有意的边界（见 [§9.4](../design-system.md#94-同步模板)）。
4. **新增三个字号角色**：`heading`、`heading-lg`、`hero`（`--fs-*` / `--lh-*` 及各自的 `-compact`，hero 在视口 ≥ 640 时切换宽屏值）。
   模板拥有的后台、应用页、营销页与插件已按 §3.2 的对照表把原生字号与档位外间距全部替换，模板中两条规则的存量为 0。
5. **检查框架**：`check:ui` 扫描范围加入 `plugins/*/src` 与 `plugins/*/routes`；新增 `--write-pending`、`--prune-pending` 两个命令，
   模板清单在衍生项目中失效时只警告。用法见 §9.4。

## 必须执行的动作

1. 在同步提交里运行 `node scripts/check-ui.mjs --write-pending native-font-size off-scale-spacing`，把项目当前两条新规则的存量
   登记到 `scripts/check-ui.allow.local.json` 的 `pendingReplacement`，然后运行 `pnpm check:ui` 直到通过，与同步一起提交。
   - `--write-pending` 只在引入这两条规则的这次同步中使用。它只接受 `RULE_SINCE`（两条规则均为 0.12.0）晚于
     `.template-base.json` 版本的规则，同步验证通过、基准记录更新后再运行会被拒绝。之后项目新写的违例应直接修复，
     确需保留的按文件登记 `exceptions`。
   - 存量由项目按自己的节奏替换，替换后运行 `node scripts/check-ui.mjs --prune-pending` 收紧登记。
   - 若 `pnpm check:ui` 报 `arbitrary-class` 的 `-( … )` 写法：改用已在根范围声明的 token，间距改用 §3.4 档位，字号改用字号角色类；
     确需保留的按文件登记 `exceptions`。（`--write-pending` 不接受 `arbitrary-class`。）
2. 在 brand.css 的营销作用域补上三个新角色的取值。（适用：xuanxue-saas 这类在 `[data-surface="marketing"]` 中覆盖了字号角色的项目）
   模板营销组件已改用 `text-hero`、`text-heading-lg`、`text-heading`；项目只覆盖了原有角色时，新角色在营销作用域取模板默认值，
   与项目放大后的其他角色不成比例。xuanxue-saas 的 `[data-surface="marketing"]`（含 `:root[data-site="west"]` 与 ≥ 640 的媒体查询）
   覆盖了 display、title、subtitle、body、caption、micro 六个角色；`--fs-heading` / `--lh-heading`、`--fs-heading-lg` / `--lh-heading-lg`、
   `--fs-hero` / `--lh-hero` 在这些作用域中的取值**由设计师在同步时确定**，按 §8.2 由设计师确认后写入 brand.css。
   没有覆盖字号角色的项目不需要此步。

## 配置变更

- `packages/ui/src/styles/globals.css` 新增 `--fs-heading`、`--lh-heading`、`--fs-heading-lg`、`--lh-heading-lg`、`--fs-hero`、`--lh-hero`
  及各自的 `-compact` 值（取值来源为 `packages/ui/src/lib/type-scale.ts`），对应类名 `text-heading`、`text-heading-lg`、`text-hero`。
- `scripts/check-ui.allow.local.json`（项目自有）：同步时由 `--write-pending` 写入两条新规则的 `pendingReplacement`。
- 新增模板文件 `scripts/check-ui.pending-baseline.json`（模板存量基线，衍生项目不改，也不做基线检查）。

## 数据库变更

无

## 部署顺序

无。规则只影响本地与 CI 的检查；模板组件的字号与间距替换随正常部署生效。

## 验证

1. `pnpm check:ui` 通过；`check-ui.allow.local.json` 新增的待替换登记数与 `--write-pending` 输出的「新登记待替换 N 处」一致。
2. 对同步后的 `/dev/ui#type-scale` 与项目营销页、后台页截图，与同步前对比（§9.4）；补了营销作用域取值的项目重点看首屏标题与区块标题。

**预期存量**（2026-12-02 用模板 main 的 `scripts/check-ui.mjs` 与 `check-ui.allow.json` 对本机副本只读统计，项目代码为同步前的状态）：

| 项目 | `native-font-size` | `off-scale-spacing` |
|---|---|---|
| xuanxue-saas（main d3ead4b3，模板 0.11.1） | 9 处 / 4 个文件 | 504 处 / 128 个文件 |
| product-res（main bac5475，模板 0.7.2） | 614 处 / 103 个文件 | 93 处 / 40 个文件 |

- 按文件来源拆分（与模板同路径的文件，按是否与项目当前基准提交中的模板版本一致区分）：

  | 项目 / 规则 | 项目自有文件 | 改过的模板文件 | 未改动的模板文件 |
  |---|---|---|---|
  | xuanxue-saas `native-font-size` | 2 / 1 | 7 / 3 | 0 |
  | xuanxue-saas `off-scale-spacing` | 349 / 77 | 154 / 50 | 1 / 1 |
  | product-res `native-font-size` | 417 / 46 | 176 / 47 | 21 / 10 |
  | product-res `off-scale-spacing` | 22 / 8 | 66 / 27 | 5 / 5 |

  未改动的模板文件同步后取模板版本，这部分存量会消失；改过的模板文件经三方合并后，模板一侧的替换会消去其中一部分。
  因此 `--write-pending` 实际登记数不超过上表总数，以同步分支上的输出为准。
- 两个项目当前都没有会被新的 `-( … )` 检查拦下的写法。
- xuanxue-saas 的间距存量主要是 `gap-5`（99）、`gap-2.5`（53）、`py-2.5`（27）、`sm:pb-28`（26）、`pt-5`（24）；
  product-res 的字号存量主要是 `text-xs`（344）、`text-sm`（177）、`text-lg`（36）。
- product-res 停在 0.7.2，影响推迟到它同步到本版本时；存量登记后可以长期保留，不阻塞同步。

## 回滚

从 `scripts/check-ui.mjs` 的 `RULES` 中移除对应规则即可停用检查；`check-ui.allow.local.json` 中已登记的待替换条目保留无害
（规则停用后这些登记会作为失效登记报错，按 `--prune-pending` 收紧即可）。新增的字号角色与模板组件的替换不需要回退。

## 已知问题

- 扫描只覆盖 `.tsx`；`.ts` 中的 cva 变体、样式常量里的原生字号与档位外间距不会被发现。
- `native-font-size` 扫描所有字符串片段，普通字符串（如文档示例）里出现的字号类名也会报，确属误报时按文件登记 `exceptions`。
- `exceptions` 指向的文件已不存在或已不违规时不报错，只有 `pendingReplacement` 做失效检查。
