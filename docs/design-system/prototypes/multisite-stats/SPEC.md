# 事项 262 多站统计界面设计规格与图表第 3、4 实色

设计师 2026-12-12 定稿。

- 确认记录：使用者：「可以，按推荐方案开工」（2026-12-12，bot:saas总管 事项 262，拍板提问事件 e4428 附合成方案第 8 节 Q2 推荐 A「本期同步请设计师为 @saas/ui/charts 补 --chart-3、--chart-4 两个实色（浅深色均达标）并同步到总控台」，主人回复事件 e4430）；设计师：按设计规范 §3.2/§3.4/§8.2 核定色值对比度与全部 16 块样张，2026-12-12 看图验收 PR #732 通过。
- 样张与导图：本目录下 16 块独立画板 `<画板>.html`（共用 [`styles.css`](./styles.css)，直接离线打开即显示固定状态）与同名 `<画板>.png`（共 16 张，含 6 张 390px 手机画板，其中 1 张英文版；设计师逐张核对确认，零横向溢出）；导图记录见 [`RESULT.md`](./RESULT.md)。
- 与既有 `admin-charts` 设计系统保持完全同源，只新增两个图表实色 token（`--chart-3`、`--chart-4`），不新增其他颜色、字号、间距档位或新 UI 组件。

---

## 1. 图表新增第 3、4 实色 token（`--chart-3`、`--chart-4`）

### 1.1 色值与对比度（经 `packages/ui/tools/contrast.mjs` 实测）

| Token | 语义色相 | 浅色（卡片 `#ffffff`） | 浅色对比度（样张/模板同口径） | 深色色值 | 深色对比度（样张口径，卡片 `#171717`） | 深色对比度（模板实测，卡片 `#252525`） | 90 天不满周浅档（`color-mix(in oklab, var(--chart-N) 45%, var(--card))` + 1px 系列色描边） |
|---|---|---|---:|---|---:|---:|---|
| `--chart-1`（现有） | 蓝 | `#257de0` | 4.13:1 | `#338ced` | 5.22:1 | 4.46:1 | 描边：浅 4.13:1 / 深样张 5.22:1、深模板 4.46:1 |
| `--chart-2`（现有） | 橙 | `#ef6c2a` | 3.07:1 | `#e76624` | 5.40:1 | 4.62:1 | 描边：浅 3.07:1 / 深样张 5.40:1、深模板 4.62:1 |
| **`--chart-3`（新增）** | **青绿** | **`#0f9183`** | **3.89:1** | **`#25b8a4`** | **7.23:1** | **6.18:1** | 浅 `#a2ccc7` + `#0f9183` 描边；深样张 `#2b5c55` + `#25b8a4` 描边（模板按 `--card: #252525` 动态混色） |
| **`--chart-4`（新增）** | **梅紫** | **`#9b3d8e`** | **6.08:1** | **`#b85da8`** | **4.41:1** | **3.77:1** | 浅 `#d2a6cc` + `#9b3d8e` 描边；深样张 `#5b3755` + `#b85da8` 描边（模板按 `--card: #252525` 动态混色） |

> 口径说明：样张 [`styles.css`](./styles.css) 深色卡片底色取 `#171717`（与 `saas-console` 一致），模板基线 `packages/ui/src/styles/globals.css` 深色卡片 `--card`（`--surface-3`）为 `#252525`，浅色卡片同为 `#ffffff`。两套口径 4 色全部 ≥ 3:1。

选色依据（含常见色弱验证，Machado 2009 严重度 1.0 矩阵 + OKLab 欧氏距离）：
- 浅色 4 色最小两两间距：正常视觉 `0.170`、绿色盲（Deutan）`0.086`、红色盲（Protan）`0.109`、蓝色盲（Tritan）`0.035`；
- 深色 4 色最小两两间距：正常视觉 `0.188`、绿色盲 `0.100`、红色盲 `0.121`、蓝色盲 `0.072`；
- 放弃蓝紫色（`#8b5cf6` / `#a87ff5`）是因为在红绿色盲下与 `--chart-1` 蓝色距离跌到 `0.013`–`0.032` 几乎撞色；改用青绿 + 梅紫后四色在普通视觉与红绿色盲下均有明显明度与色相差，且与状态绿（`--success-text`）、警告黄（`--warning`）、报错红（`--destructive`）互不混淆。

### 1.2 涉及修改的样式与组件逻辑

1. `saas-template/packages/ui/src/styles/globals.css`：
   - `:root`（167–169 行附近）补充 `--chart-3: #0f9183;`、`--chart-4: #9b3d8e;`；
   - `.dark`（328–329 行附近）补充 `--chart-3: #25b8a4;`、`--chart-4: #b85da8;`。
2. `saas-template/packages/ui/src/charts/chart.tsx`：
   - `seriesTone(index)` 改为返回 `{ color: ((index % 4) + 1) as 1 | 2 | 3 | 4, hatch: index >= 4 }`（索引 0–3 实色，4 起循环 1–4 并加斜纹）；
   - `HatchPatterns` 改为从索引 `4` 起生成斜纹图案（`Math.max(0, props.count - 4)`）。
3. `saas-template/packages/ui/src/charts/charts.css`：
   - 补齐 `.sc-fill-3/.sc-fill-4`、`.sc-hatch.sc-fill-3/.sc-hatch.sc-fill-4`、`.sc-bar-3/.sc-bar-4`、`.sc-bar-partial-3/.sc-bar-partial-4`（含 `:not(.sc-bar-partial-hatch)` 的 `color-mix(in oklab, var(--chart-3/4) 45%, var(--card))`）、`.sc-line-3/.sc-line-4`、`.sc-hatch-ground-3/.sc-hatch-ground-4`。
4. `saas-template/packages/ui/tools/contrast.mjs`：
   - 第 651 行图表对比度检查数组加入 `'--chart-3'`、`'--chart-4'`。
5. `saas-console`：
   - 通过 `scripts/sync-charts.mjs` 同步 `charts.css`、`chart.tsx`、`tokens.css`（含 `:root`、`:root[data-theme="dark"]`、`@media (prefers-color-scheme: dark)`）；
   - `Overview.tsx:197` 与 `DashboardView.tsx:187, 391` 统一改用 `seriesTone(index)` 生成 `sc-fill-${tone.color}` 与 `tone.hatch && 'sc-hatch'`，保证图例、堆叠柱、悬停提示与各站对比表色块 100% 一致。

---

## 2. 模板后台概况页 `/admin/` 多站切换器

基于 `apps/web/src/features/admin/ui.tsx`（`AdminPage`）与 `dashboard-view.tsx`（`AdminDashboardView`），复用现有 `@saas/ui` 与 `@saas/ui/charts` 组件，不新增组件。

| 场景 | 布局与组件规则 |
|---|---|
| 单站项目（`template.config.ts` 未配置 `sites`） | **完全不渲染站点切换器**，与现状零差异 |
| 多站项目（2–3 站） | 在 `AdminPage` 的 `actions`（`flex flex-wrap items-center gap-2`）内、时间范围 `RangeTabs` 左侧放一组 `RangeTabs`；顺序为已配置各站 + 末尾「全部站点 / All sites」（与现有列表页 `siteFilter` 一致），默认选中当前 Host 站点 |
| 多站项目（≥ 4 站） | 站点切换自动换用 `@saas/ui` 现有 `Select`（`min-w-36`，触屏自动 44px 高），选项为各已配置站 +「全部站点 / All sites」，避免分段条过长 |
| 手机 390px 与英文（`en`）溢出 | `AdminPage` 标题栏 `flex-wrap gap-3`，`actions` 内部 `flex-wrap gap-2`：站点切换独占一行、时间范围另起一行；`RangeTabs` 容器加 `max-w-full overflow-x-auto`，选项 `whitespace-nowrap`（按钮文字绝不折行或截断）。实测英文 `Ganjiday \| Arcanumber \| All sites` + `7 days \| 30 days \| 90 days` 在 390px 宽下零溢出 |
| 未归属历史数据（`unassignedHistory: true`） | 在页脚截止时间说明下方紧跟一行 `text-caption text-muted-foreground`（间距 `gap-1` / `4px`）：<br>- 中文：`含未标明所属站点的历史记录；只看单站时不包含这部分数据，切到「全部站点」可查看合计。`<br>- 英文：`Includes older records without a site; they appear under All sites only.`<br>为 `false` 或未传时不显示 |

间距全部落于 13 档内：`gap-1`（4）、`gap-2`（8）、`gap-3`（12）、`gap-4`（16）、`gap-6`（24），后台容器内边距沿用 `p-4 sm:p-6`。

---

## 3. 总控台 `saas-console`（`console.ezarouter.cc`）多站总览与分站/部署页

### 3.1 总览页（`/`）

1. **顶部站点切换**：
   - ≤ 4 站（含「全部站点」共 ≤ 5 项，当前为 `全部站点 | Arcanumber | 干支日 | MemeWhirl`）：沿用 `RangeTabs`；容器设 `max-width: 100%; overflow-x: auto; scrollbar-width: none`，选项 `white-space: nowrap`。手机 390px 下「总览」独占首行，站点切换占第二行，时间范围与「刷新」占第三行。
   - 未来 > 4 站（含「全部站点」≥ 6 项）：站点切换自动切为原生 `<select>`（复用 `styles.css` 现有 `select` 样式，`min-width: 144px`，触屏 44px 高），保持顶部整洁。
2. **堆叠柱状图（新注册、收入）**：
   - 3 站实色：Arcanumber 蓝（`--chart-1`）、干支日 橙（`--chart-2`）、MemeWhirl 青绿（`--chart-3`）；第 4 站用梅紫（`--chart-4`）；第 5 站起用 4 色循环 + 斜纹。
   - 对比表色块、图例色块、悬停提示色块、柱段全部走同一个 `seriesTone(index)`。
3. **各站对比表（宽屏表格 / 手机 `.m-cards`）**：
   - 3 行独立展示，点站名进对应页（`Arcanumber` → `/sites/xuanxue/s/west`，`干支日` → `/sites/xuanxue/s/east`，`MemeWhirl` → `/sites/memewhirl`）。
   - 同部署站点在站名下方加一行 `.small.muted` 副信息：桌面写 `arcanumber.com · 玄学 · 上线第 53 天`、`ganjiday.com · 玄学 · 上线第 53 天`；手机卡片写 `arcanumber.com · 玄学`（与上线天数不挤到状态徽标上）。
   - 单站部署（`MemeWhirl`）保持简洁，只写 `上线第 18 天`，不加所属部署字样。
4. **断连态（深色异常态已出稿）**：
   - 同部署断连时顶栏合并为 **1 条** `.notice.warn`：`玄学（Arcanumber、干支日）暂时连不上，下面的汇总不含这两站的数据，可稍后点「刷新」重试。`
   - 对比表中 `Arcanumber` 与 `干支日` 均保留原色块占位，状态标 `<Badge tone="danger">连不上</Badge>`，数字均显示 `—`；其余在线站（`MemeWhirl`）正常汇总与展示。

### 3.2 多站部署的分站页（`/sites/xuanxue/s/east`、`/sites/xuanxue/s/west`）与部署页（`/sites/xuanxue`）

| 区域 | 分站页（如 干支日 `/sites/xuanxue/s/east`） | 部署页（玄学 `/sites/xuanxue`） | 单站部署（`/sites/memewhirl`） |
|---|---|---|---|
| 页头标题与副行 | `<h1>干支日</h1>`<br>`线上 · ganjiday.com · 属于玄学部署` | `<h1>玄学</h1>`<br>`线上 · 共用部署（arcanumber.com · ganjiday.com）` | 保持现状不变 |
| 右上角外链 | 跳**本站规范域名**：`退款审核 ↗`、`原站后台 ↗` | 跳部署入口：`退款审核 ↗`、`待本人确认 ↗`、`原站后台 ↗` | 保持现状不变 |
| 范围切换条（页头与页签之间，间距 12px） | `RangeTabs`：`Arcanumber \| 干支日 \| 全部（玄学）`（选中当前站）；右侧放次要链接 `设置与模型在玄学部署管理 →`（桌面同行右对齐，手机 390px 自动换行左对齐） | `RangeTabs`：`Arcanumber \| 干支日 \| 全部（玄学）`（选中 `全部（玄学）`） | 不显示 |
| 页签（`.tabs`） | `概况 \| 订单 \| 用户 \| 积分`（启用 Studio 时加 `作品审核`）；**不含「设置」「模型」** | `概况 \| 订单 \| 用户 \| 积分 \| 设置 \| 模型`（启用 Studio 时加 `作品审核`） | 保持现状不变 |
| 「概况」下方运维卡片 | 不显示部署共用的「运行状态」「近期告警」 | 显示两站合计业务概况 + 共用的「运行状态」「近期告警」 | 保持现状不变 |
| 「设置」「模型」顶部提示 | 无此页签 | 顶部放 `.notice.warn`：`由 Arcanumber、干支日共用，修改会同时影响两站。` | 不显示 |
| 「积分」顶部说明 | 注明仅显示本站空间与独立余额；免费赠送/每日领取按邮箱跨站共用上限 | 同现状，注明全部署空间 | 保持现状不变 |

手机 390px 范围切换条：3 项 `Arcanumber | 干支日 | 全部（玄学）` 实测单行完整放下无需滚动；未来分站更多时横滑（右缘渐隐 `data-more`），> 4 站自动切原生 `<select>`。

---

## 4. 样张清单与原型索引行

### 4.1 全部 16 块已验收画板与同名 PNG（本目录，含 6 张 390px 手机，其中 1 张英文）

1. [`ChartTokensLight.html`](./ChartTokensLight.html) / [`ChartTokensLight.png`](./ChartTokensLight.png)（1280 浅色：4 实色 + 90 天不满周 + 5 站斜纹规范）
2. [`ChartTokensDark.html`](./ChartTokensDark.html) / [`ChartTokensDark.png`](./ChartTokensDark.png)（1280 深色：同上）
3. [`AdminOverviewDesktopLight.html`](./AdminOverviewDesktopLight.html) / [`AdminOverviewDesktopLight.png`](./AdminOverviewDesktopLight.png)（1440 浅色：模板 `/admin/` 多站切换 + 未归属历史说明）
4. [`AdminOverviewDesktopDark.html`](./AdminOverviewDesktopDark.html) / [`AdminOverviewDesktopDark.png`](./AdminOverviewDesktopDark.png)（1440 深色：模板 `/admin/` 多站切换）
5. [`AdminOverviewMobileLightEn.html`](./AdminOverviewMobileLightEn.html) / [`AdminOverviewMobileLightEn.png`](./AdminOverviewMobileLightEn.png)（390 浅色英文：模板 `/admin/` 英文移动溢出校验）
6. [`AdminOverviewMobileDark.html`](./AdminOverviewMobileDark.html) / [`AdminOverviewMobileDark.png`](./AdminOverviewMobileDark.png)（390 深色：模板 `/admin/` 手机多站切换）
7. [`ConsoleOverviewDesktopLight.html`](./ConsoleOverviewDesktopLight.html) / [`ConsoleOverviewDesktopLight.png`](./ConsoleOverviewDesktopLight.png)（1280 浅色：总控台 3 站总览 + 3 实色堆叠图 + 对比表）
8. [`ConsoleOverviewDesktopDark.html`](./ConsoleOverviewDesktopDark.html) / [`ConsoleOverviewDesktopDark.png`](./ConsoleOverviewDesktopDark.png)（1280 深色：总控台 3 站总览）
9. [`ConsoleOverviewDesktopDarkError.html`](./ConsoleOverviewDesktopDarkError.html) / [`ConsoleOverviewDesktopDarkError.png`](./ConsoleOverviewDesktopDarkError.png)（1280 深色异常态：玄学断连合并提示 + 两站「连不上」）
10. [`ConsoleOverviewMobileLight.html`](./ConsoleOverviewMobileLight.html) / [`ConsoleOverviewMobileLight.png`](./ConsoleOverviewMobileLight.png)（390 浅色：总控台手机总览 + 对比卡片）
11. [`ConsoleOverviewMobileDark.html`](./ConsoleOverviewMobileDark.html) / [`ConsoleOverviewMobileDark.png`](./ConsoleOverviewMobileDark.png)（390 深色：总控台手机总览）
12. [`ConsoleSubsiteDesktopLight.html`](./ConsoleSubsiteDesktopLight.html) / [`ConsoleSubsiteDesktopLight.png`](./ConsoleSubsiteDesktopLight.png)（1280 浅色：干支日分站页 `/sites/xuanxue/s/east`）
13. [`ConsoleSubsiteMobileLight.html`](./ConsoleSubsiteMobileLight.html) / [`ConsoleSubsiteMobileLight.png`](./ConsoleSubsiteMobileLight.png)（390 浅色：干支日分站页手机）
14. [`ConsoleDeploymentDesktopLight.html`](./ConsoleDeploymentDesktopLight.html) / [`ConsoleDeploymentDesktopLight.png`](./ConsoleDeploymentDesktopLight.png)（1280 浅色：玄学部署页设置页签 + 共用提示条）
15. [`ConsoleDeploymentDesktopDark.html`](./ConsoleDeploymentDesktopDark.html) / [`ConsoleDeploymentDesktopDark.png`](./ConsoleDeploymentDesktopDark.png)（1280 深色：玄学部署页概况页签 + 运行状态/告警）
16. [`ConsoleDeploymentMobileDark.html`](./ConsoleDeploymentMobileDark.html) / [`ConsoleDeploymentMobileDark.png`](./ConsoleDeploymentMobileDark.png)（390 深色：玄学部署页手机设置页签）

### 4.2 原型索引登记（[`../README.md`](../README.md)）

已按页面拆分登记为 5 行：图表色 token、模板 `/admin/` 概况分站切换、总控台总览、总控台分站页、总控台部署页；画布链接列统一写「本地样张」，副本列逐块列出对应 `.html`。

### 4.3 PR 阶段看图验收清单

后续模板与总控台界面 PR 提审时请附以下截图：
- **模板 PR**：多站 `/admin/` 桌面 1440 浅/深、手机 390 英文浅色（含 `unassignedHistory: true` 页脚）、单站 `/admin/` 确认无切换器；图表 4 实色 + 第 5 系列斜纹 + 90 天不满周浅色描边（浅/深）。
- **总控台 PR**：总览 1280 浅/深、390 浅/深、多站断连深色态（核对合并提示与两站「连不上」）；分站页（`/sites/xuanxue/s/east`）1280 浅 + 390 浅；部署页（`/sites/xuanxue` 概况 + 设置/模型共用提示）1280 深 + 390 深；单站（`/sites/memewhirl`）确认无范围切换条和共用提示。
