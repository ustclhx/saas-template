# 设计规范

模板与衍生项目的 UI 分层、设计 token、组件用法、动效、页面模式与设计关卡。规范以仓库为准：
token 在 `packages/ui/src/styles/`，组件在 `packages/ui/src/components/`，本文说明如何使用它们。
claude.ai 的 Design System Artifact 只是可选的可视化镜像，属于某个账号的私有缓存，不是规范来源，二者不一致时以仓库为准。

决策来源：OpenSpec change `add-ui-design-system`（design D1–D11）。组件来源与上游月份见
[`packages/ui/UPSTREAM.md`](../packages/ui/UPSTREAM.md)。

## 1. 规范来源与镜像

**唯一规范来源是本仓库**：`packages/ui`（token 与组件）、本文、原型副本（`docs/design-system/prototypes/`）。
claude.ai 的 Artifact（Design System 镜像、Design 画布）都是私有、按账号归属的，换账号或换开发者就看不到；
因此任何开发、评审与验收都不得依赖 Artifact 链接，只读仓库。

镜像是可选的个人缓存，供出设计稿时在 claude.ai 里对照：

- 打不开（换了账号、新开发者、链接失效）时，**不申请共享**，在当前账号用 Design System Artifact 类型按仓库重建一份
  （来源：`packages/ui/src/styles/` 的 token、`packages/ui/src/index.ts` 与 `chat.ts` 的公开组件、本文的用法与对比度说明）。
  重建的镜像只给自己用，链接不写回仓库。
- 镜像内的 README 记录它对应的仓库提交；判断是否落后（退出码 0 表示不落后）：

```sh
git merge-base --is-ancestor "$(git log -1 --format=%H -- packages/ui/src)" <镜像记录的提交> && echo 镜像为最新
```

- 落后时以本文与 `packages/ui` 为准；需要时按仓库差异增量同步或直接重建，不必随每次发版同步。
- 设计画布同理：确认后的画布以副本文件为准（§8、`ui-design` 技能），原型索引里的画布链接只是确认时的记录，可能只对确认者的账号可见。

衍生项目同样以自己仓库的 `docs/design/visual-system.md`、`brand.css` 与原型副本为准，项目镜像也是可选缓存。

## 2. 分层

自下而上，每层只依赖下一层：

| 层 | 位置 | 说明 |
|---|---|---|
| 框架 | TanStack Start + Tailwind CSS v4 | 路由、SSR 与工具类生成 |
| 底层交互 | `radix-ui` 统一包 | 焦点管理、键盘与无障碍语义；不使用拆分的 `@radix-ui/react-*`。Base UI 以后再评估 |
| 组件层 | `packages/ui`（`@saas/ui`） | 以 Fluid Functionalism 的 Radix 版为主、shadcn 补缺，逐个组件接入并适配（`UPSTREAM.md`）|
| 设计 token | `packages/ui/src/styles/globals.css` → `presets/*.css` → `apps/web/src/styles/brand.css` | 三层：基线 → 预设 → 项目品牌，见第 3 节 |
| 页面模式 | 工作台、列表、表单、营销区块等 | 由组件组合而成的固定版式，见第 6 节 |
| 业务页面 | `apps/web/src/routes`、`apps/web/src/features` | 只组合 `@saas/ui` 与 `@saas/ui/project`，不写死颜色与尺寸 |

边界由检查脚本落地，不只靠约定：

- `pnpm check:deps`：`radix-ui`、`motion`、`lucide-react`、`class-variance-authority` 等只允许 `@saas/ui`
  依赖与导入，`@radix-ui/*` 在任何包中都禁止。规则在 `scripts/check-deps.rules.json`。
- `pnpm check:ui`（并入 `pnpm check`）：扫描 `apps/**/src/**/*.tsx`，禁止颜色字面量（hex / rgb / hsl / oklch）、
  className 任意值（`-[...]`）、原生 `<select>` 与 `confirm()` / `alert()`。例外逐文件登记在
  `scripts/check-ui.allow.json`（模板）与 `scripts/check-ui.allow.local.json`（项目），每条写明规则与原因。

## 3. 设计 token

### 3.1 三层归属

| 层 | 文件 | 归属 | 内容 |
|---|---|---|---|
| 基线 | `packages/ui/src/styles/globals.css` | 模板 | Fluid 默认视觉（中性灰阶）：语义色、表面阶梯、阴影、交互态、层级、字号阶梯；`@layer base` |
| 预设 | `packages/ui/src/styles/presets/{neutral,blue,violet,green}.css` | 模板 | 只覆盖强调色与焦点环，挂在 `<html data-preset="…">`，同为 `@layer base` |
| 品牌 | `apps/web/src/styles/brand.css` | 项目 | 项目品牌值；不分层，普通 `:root` / `.dark` 选择器即可覆盖前两层 |

模板基线刻意保持中性，不按任何具体产品的参考调整；视觉方向由衍生项目提供参考后写在品牌层。
`apps/web/src/styles/app.css` 已把 `brand.css` 作为最后一个导入，项目不需要改 `app.css`。

### 3.2 token 清单

数值会随上游与预设调整，本表只列名称与用途；当前取值直接从源文件读取：

```sh
# 基线（浅色在前，.dark 在后）
grep -nE -- '^ +--[a-z0-9-]+:' packages/ui/src/styles/globals.css
# 各预设覆盖的变量
grep -nE -- '--[a-z0-9-]+:' packages/ui/src/styles/presets/*.css
# 项目品牌层实际生效的覆盖（模板版本只有注释，无输出）
grep -nE -- '^ *--[a-z0-9-]+:' apps/web/src/styles/brand.css
```

| 类别 | 变量 | 工具类 | 用途 |
|---|---|---|---|
| 页面与容器 | `--background` `--foreground` `--card(-foreground)` `--popover(-foreground)` | `bg-background` `text-foreground` `bg-card` `bg-popover` | 页面底色取 `--surface-1`，卡片与弹层取 `--surface-3` |
| 强调 | `--primary` `--primary-foreground` `--primary-text` | `bg-primary` `text-primary-foreground` `text-primary-text` | 主按钮等实心强调；预设与品牌层改这里换色。强调色作文字（链接）用 `--primary-text`，深色预设下为更亮的同色系以满足 4.5:1 |
| 次级 | `--secondary(-foreground)` `--muted` `--muted-foreground` | `bg-secondary` `bg-muted` `text-muted-foreground` | 次要底色、说明文字（在 muted 与高层表面上满足 4.5:1） |
| 较重强调底 | `--accent` `--accent-foreground` | `bg-accent` | Fluid 原值，较重；普通悬停与当前项改用 `bg-hover` / `bg-active` |
| 中性填充 | `--neutral-fill` | `bg-neutral-fill` | 灰色实心 Badge 等中性底（与 `--accent` 默认同值但独立）；品牌层改 `--accent` 不影响它，一般不需要覆盖 |
| 状态 | `--destructive` `--destructive-light` `--success` `--success-text` `--warning` | `text-destructive` `bg-destructive-light` `text-success` `text-success-text` `text-warning` | 危险、成功与提醒（对话「未完成」，浅 `#8a5a00` / 深 `#fcd34d`）。`--destructive`、`--warning` 作文字时（含自身 10%–15% 淡底上）满足 4.5:1；`--success` 在淡底上不足，文字（成功提示、徽标、「已配置」等）用 `--success-text`（成功色 72% 与正文色混合，默认浅约 `#1a622e` / 深约 `#71d783`，随 `--success` 变），`--success` 只作图标。状态徽标与提示条的配色统一取 `statusTone`（`packages/ui/src/lib/status-tone.ts`，`@saas/ui` 导出），中性项为透明底加 `--border` 内描边与次要文字；文字不带透明度；每项在页面与卡片上（工具卡片徽标另算悬停底色）的对比度由预设测试与 `pnpm check:ui` 检查 |
| 边框与输入 | `--border` `--input` | `border-border` `border-input` | 边框由前景色混出，随明暗自动变化 |
| 对话填充 | `--chat-fill` | `bg-chat-fill` | 前景色 6% 半透明：用户气泡、不可用的输入框。叠在所处表面上，卡片上同样可见（深色下 `--secondary` 与卡片同色） |
| 交互态 | `--hover` `--active` `--selected` `--tint` `--tint-hover` | `bg-hover` `bg-active` `bg-selected` `bg-tint` | 悬停、按下、选中与按钮底色层 |
| 焦点与品牌强调 | `--fluid-accent` `--fluid-accent-text` `--focus-ring` `--ring` | `bg-fluid-accent` `text-fluid-accent-text` `ring-ring` | 唯一的品牌强调色：开关、选区与焦点环；焦点环与背景、与主按钮 ≥ 3:1。`--fluid-accent-text` 为强调色作小字（强调色 64% 与正文色混合，默认浅约 `#305a9e` / 深约 `#8ab0fa`，浅色更深、深色更亮，随预设换色） |
| 表面阶梯 | `--surface-1` … `--surface-8` | `bg-surface-1` … `bg-surface-8` | 浅色靠阴影分层，深色层级越高越亮 |
| 阴影 | `--shadow-1` … `--shadow-8` | `shadow-surface-1` … `shadow-surface-8` | 与表面层级配对使用 |
| 圆角 | `--radius` `--button-radius` | `rounded-sm/md/lg/xl` | 基准值；控件 `rounded-lg`、容器 `rounded-xl`；按钮、选择器与弹窗的形状另由 `ui.shape` 控制。`--button-radius` 基线不设，按钮按形状取默认圆角（pill 20px、rounded 同 `--radius`、sharp 1px）；品牌层设了就覆盖所有按钮的圆角（含链接样式按钮与 `asChild` 链接，焦点框跟着走），例如全圆角 `--button-radius: 9999px` |
| 字号阶梯 | `--fs-*` / `--lh-*`（hero、display、heading-lg、heading、title、subtitle、body、caption、micro，各含 `-compact`；hero 在视口 ≥ 40rem 时由媒体查询切换） | `text-hero` `text-display` `text-heading-lg` `text-heading` `text-title` `text-subtitle` `text-body` `text-caption` `text-micro` | 页面只用这九个角色，不写原生或任意字号（`check:ui` 的 `native-font-size`）；取值、用途与对照表见下文「字号阶梯」 |
| 容器查询 | `--container-chat-message`（23rem） | `@chat-message:` | ChatMessage 助手消息的版式阈值，见 §6.1 |
| 层级 | `--z-sticky` `--z-overlay` `--z-modal` `--z-popover` `--z-tooltip` `--z-toast` | — | 离开组件流的浮层只用这些值；Toast 在模态与提示之上 |
| 控件 | `--control-border` `--field-border` `--switch-thumb-on` `--switch-thumb-off` | — | 复选框边框与开关关闭轨道、输入类边框、开关滑块 |
| 字体 | `--font-sans` | `font-sans` | 自托管 Inter 可变字体（opsz），中文回退系统字体 |
| 图表色 | `--chart-1`（蓝）`--chart-2`（橙）`--chart-3`（青绿）`--chart-4`（梅紫）`--chart-spark` `--chart-grid` `--chart-guide` `--chart-ramp-1` … `-6` `--chart-ramp-text-1` … `-6` | —（不提供工具类） | **只用于图表**（[§6.5](#65-图表)）：系列色、走势线、网格、悬停参考线与留存蓝阶（每档配一个格内文字色），浅深各一套、蓝阶共用；不随预设与品牌层变化。系列色与走势线对卡片 ≥ 3:1、留存格文字对格子 ≥ 4.5:1（`pnpm check:ui` 与预设测试）；页面与插件里（`.tsx`、`.ts`、样式表，含品牌层 `brand.css` 覆盖）出现 `--chart-*` 时 `check:ui` 的 `chart-token` 报错 |

新增 token 先改基线（模板）或品牌层（项目），再用工具类引用；页面中不出现原始颜色值。

**字号阶梯**（设计稿 D1、D2：[`type-scale/`](design-system/prototypes/type-scale/)，使用者 2026-12-02 确认）。
角色只管字号与行高，字重（`font-semibold`、`font-bold`）与字距（`tracking-tight`）由页面给出；字号与明暗无关。
取值的唯一来源是 `packages/ui/src/lib/type-scale.ts` 的 `typeStyles`（hero 的宽屏值在 `wideTypeStyles`），
`globals.css` 的变量须与之一致（`packages/ui/test/type-scale.test.ts` 校验）；`/dev/ui#type-scale` 有全部角色的样张。

| 角色 | 工具类 | default 字号 / 行高（px） | compact 字号 / 行高（px） | 用途 |
|---|---|---|---|---|
| hero | `text-hero` | 36 / 40，视口 ≥ 640 为 48 / 52 | 32 / 36，视口 ≥ 640 为 40 / 44 | 营销首屏与营销页面的主标题，每页至多一个 |
| display | `text-display` | 28 / 34 | 24 / 30 | 营销区块标题、文章标题、价格等大数字 |
| heading-lg | `text-heading-lg` | 24 / 32 | 20 / 26 | 应用页与后台页的页面标题 |
| heading | `text-heading` | 20 / 28 | 18 / 24 | 下面还带一级标题的分节或卡片标题、长文二级标题、首屏导语 |
| title | `text-title` | 16 / 22 | 15 / 20 | 卡片与分组标题、长文正文、导语 |
| subtitle | `text-subtitle` | 14 / 20 | 13 / 18 | 小标题（配半粗） |
| body | `text-body` | 14 / 20 | 12 / 18 | 界面正文、表格、表单 |
| caption | `text-caption` | 12 / 16 | 11 / 14 | 说明文字、徽标、时间 |
| micro | `text-micro` | 11 / 14 | 10 / 12 | 角标、键帽等极小文字 |

**标题规则**（使用者 2026-12-03 确认）：应用页的页面标题用 heading-lg（24）。页面里的分节标题和卡片、面板标题用 title（16）。当一个分节或卡片下面还有一级标题时，上一级用 heading（20），相邻两级标题不同号。工作台首页的问候语不算页面标题，用 display；对话页（包括 agents 对话页）工具行里的对话名称不按页面标题取值，用 subtitle 半粗。

compact 一列只在组件内部生效（组件经 size-context 按密度取类）。页面上直接写的 text-<角色> 不随 ui.density 变化，始终取 default 值；hero 随视口的切换不受密度影响。

字号类要写完整的类名，不要动态拼接（例如 `` text-${x} ``）：`check:ui` 发现不了这种写法，Tailwind 也不会生成拼出来的类。按条件切换时写出各个完整类名再选用。

新增或修改角色属于新增 token，由使用者确认；改 `typeStyles` 后运行 `node packages/ui/scripts/generate-type-scale.mjs`
重新生成 `typeClasses`，并同步 `globals.css` 与 `lib/utils.ts` 的 tailwind-merge 字号组。

**原生字号 → 角色对照表**（D2）。存量替换只换字号类：原有的字重、字距、颜色类与行高覆盖（`leading-7`、`leading-normal` 等）原样保留，
没有行高覆盖的随角色；带断点前缀的成对写法合并为一个角色类，断点切换由角色负责。`plugins/` 按同一张表处理。
表中没有覆盖的情况先问设计师，不自行决定。

| 原生类 | 落到角色 | 说明 |
|---|---|---|
| `text-xs` | caption | 不用 micro；micro 只留给角标与键帽 |
| `text-sm` | body | 带半粗的小标题也落 body，保留原有字重 |
| `text-base` | title | 字号不变，行高 24 → 22；原有 `leading-*` 保留 |
| `text-lg` | title；紧跟 hero 的两处导语落 heading | heading 的两处：`features/marketing/sections/hero.tsx`、`features/marketing/pricing-frame.tsx`。下列 6 处按标题规则另行取值 |
| `text-xl` | heading | 下列 6 处按标题规则另行取值 |
| `text-2xl` | heading-lg | |
| `text-3xl` | display | 营销区块标题，30 → 28。下列 6 处按标题规则另行取值 |
| `text-4xl` | 按页面落 hero 或 display | hero：`sections/hero.tsx`、`pricing-page.tsx`、`blog/blog-hub.tsx`、`routes/guides/index.tsx`、`not-found.tsx`；display：`routes/blog/$slug.tsx`、`routes/guides/$slug.tsx`、`routes/legal/$slug.tsx` |
| `text-5xl` | hero | 与 `text-4xl` 成对出现（`text-4xl sm:text-5xl`）时两个类合并为一个 `text-hero` |

按标题规则另行取值的 6 处（路径相对仓库根）：

1. `plugins/agents/src/web/list-page.tsx` 列表页标题：heading → heading-lg。
2. `apps/web/src/routes/account/index.tsx` 页面标题：display → heading-lg。
3. `apps/web/src/features/billing/billing-sections.tsx` 的 `BillingSection` 分节标题（下面还有卡片标题）：title → heading。
4. `apps/web/src/features/deletion/deletion-section.tsx` 删除账户卡片标题：heading → title。
5. `apps/web/src/features/billing/billing-sections.tsx` 的 `BillingPageTitle`（顶部布局下的页面标题）：display → heading-lg。
6. `apps/web/src/routes/app/$slug/api-keys.tsx` 页面标题：heading → heading-lg。

路径相对 `apps/web/src`（`sections/` 指 `features/marketing/sections/`，`blog/` 指 `features/marketing/blog/`，`not-found.tsx` 在 `features/marketing/`）。
文章标题（来自内容、可能很长）按画布推荐的 A 落 display，页面自己写死的短标题落 hero。
以后改成 B（文章标题也落 hero）只需改 `routes/blog/$slug.tsx`、`routes/guides/$slug.tsx`、`routes/legal/$slug.tsx` 三处落点。

**字体预加载**（add-marketing-critical-path）：根布局对 `apps/web/src/features/theme/fonts.project.ts` 的
`projectFontPreloads(defaults)` 返回的每一项输出 `<link rel="preload" as="font">`，默认是模板的 Inter 拉丁子集（约 71KB）。
预加载在首帧前占用带宽，只预加载首屏正文确实使用的字体：品牌层用 `--font-sans` 换掉 Inter 时返回 `[]`；
要预加载自己的字体，在该文件 `import url from './brand.woff2?url'` 后返回 `[{ href: url, type: 'font/woff2' }]`（追加用 `[...defaults, …]`）。
该文件归项目所有，模板同步不覆盖。`brand.css` 覆盖了 `--font-sans` 而首页仍预加载 Inter 时，`pnpm build` 会打印警告。

**度量匹配回退字体**：字体栈中 Inter 之后是 `"Inter Fallback"`（`globals.css`，本地 Arial / Liberation Sans 按 Inter 的宽度与纵向度量缩放）
与 `"Inter Fallback Roboto"`（没有 Arial 的 Android 上用系统 Roboto，按同样方法缩放），
慢网下 Inter 晚于首帧到达时换字不再改变换行，避免版面跳动（CLS）。它只覆盖 Inter 拉丁子集的字符，加载完成后的外观不变。
项目换掉 Inter 时新字体栈不含它，规则自然不生效；若自己的字体也以 `font-display: swap` 加载，可按同样方法定义回退字体。

### 3.3 主题预设与 ui 配置

`template.config.ts` 的 `ui` 段：

| 键 | 取值 | 作用 |
|---|---|---|
| `preset` | `neutral`（默认）`blue` `violet` `green` | 强调色与焦点环；根布局在 SSR 时写入 `<html data-preset>`，首屏无闪烁 |
| `shape` | `sharp` `rounded`（默认）`pill` | 按钮、选择器与弹窗的圆角形状，经 `UiRoot` 下发 |
| `density` | `default`（默认，控件 36px）`compact`（28px） | 控件尺寸与字号阶梯；触屏（粗指针）上 default 档常规控件为 44px，compact 档只扩大点击区域（[§4 触控目标](#4-组件用法)） |

省略的键取默认值，未知取值在构建期报错。新建项目时可用生成器参数选预设，写入 `template.config.ts` 与
`.template-base.json`：`pnpm create-project --name acme --domain acme.example --theme violet`（可选值见 `pnpm create-project --help`）。每个预设同时定义浅色与 `.dark`，对比度由
`packages/ui/test/presets.test.ts` 断言：正文 ≥ 4.5:1，焦点环与背景、与主按钮 ≥ 3:1。项目品牌层（`brand.css`）与基线、
当前预设合并后的取值由 `pnpm check:ui` 按同一组组合检查（见 [§9.2](#92-定制顺序)），组合与计算在 `packages/ui/tools/contrast.mjs`。
明暗主题由 `themeInitScript` 在首屏前设置 `<html class="dark">`，`ThemeToggle` 提供浅色、深色与跟随系统。

### 3.4 间距阶梯

设计稿 D3（设计师 2026-12-02 确认，原型索引「间距阶梯与各语境标准间距」一行，副本 `prototypes/spacing-layout/Main.dc.html`、
`SpacingDemo.dc.html`）。只选用 Tailwind 现有的间距档位，不新增 token。档位适用于 `p*`、`m*`、`gap*`、`space-x/y-*`
及其方向变体、负值与断点前缀；`packages/ui/src/components` 内部的间距跟随上游 Fluid，不在本表范围。
档位外的数值由 `pnpm check:ui` 的 `off-scale-spacing` 规则拦截（§9.4）；「什么语境用几档」不做扫描，按下文的语境表由设计稿与界面评审把关。
间距类不要动态拼接（如 `` p-${n} ``、`` gap-${size} ``），检查发现不了，Tailwind 也生成不了；按条件切换时写出完整类名（如 `cn(compact ? 'p-4' : 'p-6')`）。

**允许的档位**（共 13 档）：

| 类名单位 | 像素 | 主要用途 |
|---|---|---|
| `0` | 0 | 清除间距、贴边 |
| `px` | 1 | 分隔线对齐、描边补偿 |
| `0.5` | 2 | 徽标内、紧贴的图标与文字 |
| `1` | 4 | 标题与说明、菜单项之间 |
| `1.5` | 6 | 标签到控件、控件内图标与文字 |
| `2` | 8 | 按钮之间、行内元素、列表项之间 |
| `3` | 12 | 单元格左右内边距、紧凑分组 |
| `4` | 16 | 字段之间、卡片之间、手机页面内边距 |
| `6` | 24 | 卡片内边距、工作台区块之间 |
| `8` | 32 | 表单分组之间、桌面页面内边距 |
| `12` | 48 | 营销区块标题到内容 |
| `16` | 64 | 营销区块上下内边距（手机） |
| `24` | 96 | 营销区块上下内边距（≥ 768） |

**档位外的数值怎么换**：按所在语境落到相邻档位，不新增档位。

| 现有数值 | 替换为 |
|---|---|
| `2.5`（10px） | 控件内用 `2`（8px）；分组之间用 `3`（12px） |
| `5`（20px） | 卡片、列表内用 `4`（16px）；卡片内边距、区块之间用 `6`（24px） |
| `10`（40px） | 应用页用 `8`（32px）；营销页用 `12`（48px） |
| `20`（80px） | 营销区块上下内边距：手机 `16`（64px），≥ 768 用 `24`（96px） |
| `3.5`、`4.5`、`7`、`9` | 就近取档：3.5 → 4，4.5 → 4，7 → 6 或 8，9 → 8 |
| `18`、`30`、`34` 等 | 属于尺寸而非间距时改用 `size-*` / `h-*` / `w-*`；确为间距时取 16 或 24 |

给右下浮动组（主题切换、Ask AI）让位的底部留白随浮动组高度变化，不是区块间距：用 `apps/web/src/styles/app.css` 的 `pb-floating-stack`
（`--floating-stack-height` 再加 16px，md 及以上有 Ask AI 时为 136px），不写数值档，也不用变量简写。

**三条使用原则**：

- **越外层越大**：控件内 4–8，字段与行 8–16，卡片与区块 16–32，营销区块 48–96。相邻两层至少差一档。
- **同级用 gap，不用 margin 叠加**：兄弟元素的间距由父级的 `gap` 给出；margin 只用于 `mx-auto` 居中和负值对齐。
- **断点只换档位，不换规则**：同一处间距在手机与桌面可以各取一档（如 `p-4 md:p-6`），两端都必须在阶梯内。

**各语境的标准间距**：「说明」中标「现状 →」的条目与当前代码不同，代码对齐另行提交，新代码按本表写。

| 语境 | 位置 | 像素 | 类名 | 说明 |
|---|---|---|---|---|
| 页面 | 页面左右内边距 · 手机 | 16 | `px-4` | 所有页面一致 |
| 页面 | 页面左右内边距 · ≥ 768（工作台、营销） | 32 | `md:px-8` | 工作台现状即此值；现状 → 营销容器各宽度都是 `px-4`，补上 `md:px-8` |
| 页面 | 页面内边距 · 后台 | 16 → 24 | `p-4 sm:p-6` | 后台信息密度更高，保留现状 |
| 页面 | 工作台内容区上内边距 | 24 | `py-6` | 与现状一致 |
| 页面 | 工作台内容区下内边距 · ≥ 768 | 48 | `md:pb-12` | 现状 → `md:pb-10`（40px，档位外）改为 12 |
| 区块 | 页面标题到第一个区块 | 24 | `gap-6` | 侧边栏布局下标题在顶部条里，此时即内容区上内边距 |
| 区块 | 应用页区块之间 | 24 | `gap-6` | 工作台内容区现状 |
| 区块 | 带小标题的大分组之间 | 32 | `gap-8` | 设置页的多个分组、顶部布局的页面分段 |
| 区块 | 营销区块上下内边距 | 64 → 96 | `py-16 md:py-24` | 现状 → `py-20`（80px，档位外）改为手机 16、≥ 768 用 24 |
| 区块 | 营销区块标题到内容 | 48 | `gap-12` | 现状 → `gap-10`（40px，档位外）改为 12 |
| 区块 | 营销标题到副标题 | 12 | `gap-3` | 与现状一致 |
| 卡片 | 卡片内边距 | 24 | `p-6` | `Card` 组件自带 `px-6 py-6`；自写面板取同值 |
| 卡片 | 卡片内边距 · 手机与紧凑卡片 | 16 | `p-4` | 列表中的小卡片、手机上的面板 |
| 卡片 | 卡片标题到说明 | 6 | `gap-1.5` | `Card` 头部自带 |
| 卡片 | 卡片头部到内容 | 24 | `gap-6` | `Card` 组件自带，不改；紧凑卡片用 16（`gap-4`） |
| 卡片 | 卡片内内容块之间 | 16 | `gap-4` | |
| 卡片 | 卡片之间 | 16 | `gap-4` | 应用页的卡片栅格 |
| 卡片 | 营销卡片之间 | 24 | `gap-6` | 产品矩阵、定价卡、文章卡 |
| 表单行 | 字段之间 | 16 | `gap-4` | 与表单组件现状一致 |
| 表单行 | 标签到控件 | 6 | `gap-1.5` | |
| 表单行 | 控件到说明或错误文字 | 6 | `gap-1.5` | |
| 表单行 | 表单分组之间 | 32 | `gap-8` | 每个分组有自己的小标题时 |
| 表单行 | 最后一个字段到操作区 | 24 | `gap-6` | |
| 表单行 | 按钮之间 | 8 | `gap-2` | 应用页现状最常用的一档 |
| 列表行 | 表格单元格内边距 | 12 × 8 | `px-3 py-2` | `DataTable` 现状；表头高 40 |
| 列表行 | 行内元素之间（头像、名称、徽标） | 8 | `gap-2` | |
| 列表行 | 控件内图标与文字 | 6 | `gap-1.5` | |
| 列表行 | 卡片式列表项之间 | 8 | `gap-2` | 手机上表格改为卡片列表时 |
| 列表行 | 工具条到表格 | 16 | `gap-4` | 筛选、搜索与表格之间 |

四种页面上的组合（`SpacingDemo` 画板）：

- **工作台页**：内容区 `px-8 py-6`（手机 `px-4`），≥ 768 下内边距 `md:pb-12`；区块之间 `gap-6`；卡片栅格 `gap-4`；卡片内边距 `p-6`。
- **后台列表**：页面 `p-6`（手机 `p-4`）；标题到说明 `gap-1`；标题到工具条 `gap-6`；工具条内控件之间 `gap-2`；工具条到表格 `gap-4`；单元格 `px-3 py-2`，表头高 40。
- **表单**：标签到控件、控件到说明 `gap-1.5`；字段之间 `gap-4`；分组之间 `gap-8`；最后一个字段到操作区 `gap-6`；按钮之间 `gap-2`。
- **营销区块**：区块 `py-16 md:py-24`；标题到副标题 `gap-3`；标题到内容 `gap-12`；卡片之间 `gap-6`；卡片 `p-6`。

## 4. 组件用法

页面只从 `@saas/ui`（模板组件）与 `@saas/ui/project`（项目组件）导入，不直接导入 Radix、motion、lucide-react
等底层库（`pnpm check:deps` 会失败）。当前可用的公开组件以 `packages/ui/src/index.ts` 为准：

```sh
grep -nE '^export' packages/ui/src/index.ts
```

规则：

- **根组件**：根布局用 `UiRoot` 包裹一次，传入 `template.config.ts` 的 `shape`、`density`；上下文 hooks 与 Provider
  不导出（随上游月度改名），只经 `UiRoot` 配置。
- **按钮**：`Button` 保留 shadcn 变体（`default` `destructive` `outline` `secondary` `ghost` `link`）与尺寸；
  需要加载态时用 `loading`，图标用 `leadingIcon` / `trailingIcon`，不要在按钮里手写转圈。
- **触控目标**（add-ui-touch-targets，设计稿见原型索引「控件触屏高度」一行，副本 `prototypes/touch-targets/`）：
  - 判断方式：按指针类型（`pointer-coarse:` 变体，即 `@media (pointer: coarse)`），不按断点。手机与平板生效，
    窄的电脑窗口与鼠标设备上任何控件都不变。类名集中在 `packages/ui/src/lib/size-context.tsx`：
    `control` / `segmentItem` 的触屏档，以及 `touchHitClass`（以控件为中心、不小于 44×44 的 `::after` 点击区域）、
    `touchHitYClass`（只做纵向扩展）、`touchRowClass`（带标签的整行行高下限 44）。
  - 取值：default 密度下 Button default / lg / icon、Input、SelectTrigger、Combobox 字段、Tabs 标签、菜单与下拉选项、
    命令面板行、DropdownSearch 在触屏上为 44（Textarea 最小 84，分段标签内项 36）；Button sm / compact / icon-sm / icon-compact
    与紧凑密度下的按钮外观不变，用 `touchHitClass` 把点击区域扩到 44×44。
  - 行与列表（第 4 组）：上下紧挨的列表行——Select、Combobox、Dropdown、命令面板的选项（`sizeMap.row`），侧边栏条目与子条目，
    RadioGroup 行——在触屏上不分密度一律 44（紧凑密度下触发器仍为 28、展开的选项为 44；行与行之间没有间隙，只扩点击区域会盖住邻行）。
    侧边栏：default 密度的搜索框与可折叠分组标题 44，lg 条目保持 48；行操作与分组操作外观 24 不变，用 `touchHitYClass` 纵向扩满行高。
    分页：项高 44、页码宽 44（手机只显示上一页、当前页、下一页，390 宽不折行）。
    复选框与开关：Checkbox 方框不变、用 `touchHitClass` 扩到 44×44；包住 Checkbox 的 `Label` 整行 44（Checkbox 与 Label 写成兄弟元素时整行不可点，
    改成 Label 包住）；Switch 默认尺寸整行 44，不带标签时另扩点击区域，紧凑尺寸带标签的行不变。
  - 规则 1：两个触控目标的可见外框之间不小于 8px（横向与纵向都算）。
  - 规则 2：间距不足 8 时按顺序选一种处理，不允许静默保留：只在触屏上加大间距（如 `gap-1 pointer-coarse:gap-2`）；
    不能加大时改用 `touchHitYClass`，在 PR 中写明是例外；都不合适时换成常规尺寸，需设计师确认。
  - 规则 3：`overflow-hidden` / `overflow-auto` 的祖先会裁掉扩展区，小号控件距这类容器的内边缘应不小于它的扩展量
    （每边 (44 − 尺寸) / 2）。控件自身带 `truncate` / `overflow-hidden` 同样会裁掉扩展区，截断放在内层元素（`apps/web/e2e/touch-hit.ts` 检查）。
    扩展区用在会折行的一行或列表上、上下间距小于扩展量时，容器加 `isolate`、扩展区加 `pointer-coarse:after:-z-10`，让它压在相邻控件下面。
    滚动列表用 `scroll-fade`（横向 `scroll-fade-x`）做边缘渐隐：它自带同值的滚动内边距，键盘移到的行不停在渐隐里，组件不另写 `scroll-py-*`。
    渐隐默认 48px（弹层与命令菜单声明 `--scroll-fade-size:32px`），列表矮时收窄到 `(高度 − 2.75rem) / 2`，保证一整行露在外面（触屏行高 `h-11`，放大字号时跟着变）。表格行操作按钮横向间距 ≥ 8（`gap-2`）；卡片内小按钮离卡片边缘 ≥ 8。
  - 按钮尺寸：和输入框、选择器并排在同一行的按钮用常规尺寸，不用小号，与字段同高（鼠标 36、触屏 44），如后台筛选条的
    「应用」「重置」（`DataTable` 已按此实现）与参数映射行的「移除」；表格行尾、卡片里的行内操作、分页与页头 actions 的按钮保持小号
    （设计师 2026-12-02 定）。
  - 非按钮的小目标（设计师 2026-12-02 定）：认证页的文字链接（忘记密码只向下扩，上方紧挨输入框）、面包屑、生成页「任务详情」等
    行内文字链接只把点击区域纵向扩到 44、横向不扩；推荐追问药丸、「已思考 N 秒」展开按钮、`DataTable` 行选择与全选复选框外观不变、
    点击区域扩到 44；公开页页头导航链接在触屏上用自身上下内边距撑到 44（手机上页头约高 16）。
  - 复选框：方框的点击区域以方框为中心扩到 44×44（不论是否包在 `Label` 里），会向左右各伸出约 14px。同一行并排多个带标签的复选框时，
    相邻两个之间至少留 16（`gap-x-4`），后一个的扩展区才不会压到前一个标签的末尾；上下堆叠的整行由 `Label` 的触屏行高 44 处理。
  - 后台导航在手机上收进抽屉（`routes/admin/route.tsx`）：抽屉里的栏目触屏高 44、上下间距 8；菜单按钮与关闭按钮 44×44、位置相同。
  - 调用方用 `className` 压低常规控件（如 `size="icon" className="size-8"`）时，`cn()` 不会去掉组件的触屏类名，
    触屏上会被放大回 44；要保持原样须同时写触屏值（`size-8 pointer-coarse:size-8`），点击区域仍由 `touchHitClass` 扩到 44。
  - 限制：`<input>` / `<textarea>` 没有 `::after`，compact 档的输入框在触屏上点击区域只有 28；以触屏为主的页面不要用 compact 输入框。
    扩展区以最近的定位祖先为参照，带 `touchHitClass` 的元素必须是定位元素（Button 自带 `relative`，`static` 时不生成扩展区）。
  - 页面里自写的小目标（文字链接、紧凑触发器等）从 `@saas/ui` 导入 `touchHitClass` / `touchHitYClass`，不手写等价长串类名；
    定位只在触屏上加（`cn('… pointer-coarse:relative', touchHitYClass)`），鼠标设备外观零变化。只向一侧扩展的写法（如登录页「忘记密码」只向下扩）
    不在这两个常量之内，就地写出并注明原因。
  - 检查：`apps/web/e2e/touch-hit.ts` 在触屏模拟下求出每个扩展区，与其他可点控件的可见外框求交；`ui-preview.spec.ts` 对整个
    `/dev/ui` 运行，`touch-targets.spec.ts` 对各验收页面运行。**只在 Nightly 的全量 e2e（与按需运行的 touch-targets）里跑，PR 的 CI 不跑**，
    改了间距的 PR 要在本地跑一次。它只检查运行时渲染出来、可见的状态（未打开的浮层、悬停或展开后的状态、别的断点不在内），
    扩展区盖住邻居外框就报，不看 DOM 顺序，宁可多报；新页面仍按规则 1 自查。固定定位层（悬浮按钮、吸底栏、弹层与非模态面板）
    与随页面滚动的内容照常互查，只放过较短方向上不超过 1px 的取整交叠。
- **选择**：用 `Select` 系列，不用原生 `<select>`。`SelectItem` 需要显式 `index`（从 0 起，与渲染顺序一致），
  它同时驱动悬停高亮注册与渲染期的高亮判断。
- **确认**：删除等危险操作用确认对话框，不用 `confirm()`；取消后焦点回到触发按钮。确认对话框用
  `AlertDialog`（受控用法替换 `confirm()`，关闭后焦点回到打开前的元素，退场期间按钮不可再次触发）。替换步骤见 [4.1](#41-替换原生控件)。
- **列表与表单**：后台列表用 `DataTable` 与 `apps/web/src/features/admin/list.ts`；表单用 `useAppForm` / `TextField`。
- **多语言文案**：组件不带英文默认文案，类型上要求调用方传入（`apps/web` 中传 `m.*()`）：

  | 组件 | 属性 | 说明 |
  |---|---|---|
  | `DialogContent` | `closeLabel` | 关闭按钮的可读名称；`showCloseButton={false}` 时不需要 |
  | `SelectTrigger` | `placeholder` | 未选择时显示的文字 |
  | `AlertDialogAction` / `AlertDialogCancel` | `children` | 按钮文字；标题与说明同样由调用方传入 |
  | `Switch` | `label` 或 `aria-label` | 不显示标签时传 `aria-label` |
  | `Tooltip` | `content` | 提示文字 |
  | `ThemeToggle` | `labels` | 由调用方传入 |
  | `DataTable` | `labels` | 全部文案必填（4.2 去掉英文默认值）；`apps/web` 用 `dataTableLabels()`（`features/i18n/table-labels.ts`）或后台的 `adminTableLabels()` |
  | `Tabs` / `TabsItem` | `aria-label` / `label` | `label` 在仅图标（`activeLabel`）时兼作可读名称；`Tabs` 的 `aria-label` 建议传 |
  | `DropdownSearch` / `DropdownEmpty` | `placeholder` / `children` | 搜索框占位文字（兼作可读名称）与无结果文字；`MenuItem`、`DropdownSubTrigger` 的 `label` 必填 |
  | `ComboboxInput` / `ComboboxChips` | `placeholder`；`clearable` 时 `clearLabel` | 占位文字与清除按钮名称 |
  | `ComboboxChips` | `chipsLabel`、`removeLabel(label)` | 已选标签组名称与每个移除按钮名称 |
  | `Combobox` / `ComboboxEmpty` | `onCreate` 时 `createLabel(query)` / `children` | 创建行文字与无匹配文字 |
  | `CommandMenu` | `labels`（`placeholder`、`suggestions`、`tabs`、`selectHint`、`tabsHint`、`closeHint`） | 搜索框占位（兼作可读名称）、建议分组标题、标签栏名称与底部按键提示；键帽字形保留 |
  | `CommandMenuDialog` | `title`（`description` 可选） | 对话框的可读名称 |
  | `SheetContent` | `closeLabel` | 关闭按钮的可读名称；`showCloseButton={false}` 时不需要（内容自带关闭按钮时） |
  | `PopoverTitle` / `SheetTitle` | `children` | 弹层标题；`PopoverContent` 需传 `aria-labelledby` 指向标题 id（Radix Popover 没有 Title） |
  | `Toaster` | `labels`（`region`、`announcement`、`close`） | 通知区域名称（可含 `{hotkey}`）、读屏播报前缀、关闭按钮名称；`toast()` 的内容与 `action.label` 由调用方传入 |
  | `SidebarProvider` | `labels`（`title`、`expand`、`collapse`、`rail`、`railResize`、`railCollapse`；开启 peek 时 `peek`） | 移动抽屉名称、触发按钮与拖拽条的名称和提示；`SidebarMenuButton` 在 `status="unread"` 时必传 `unreadLabel` |
  | `Reader`（`@saas/ui/reader`） | `labels`（`toc`、`progress`、`exportPdf`、`printPdf`、`serverPdf`、`loading`、`footnotes`、`footnoteBack`）与 `title` | 目录标题、进度条名称、导出按钮与注册服务端导出后的两个菜单项、加载播报、脚注区标题与返回链接名称；`ReaderProgress` 的 `label`、`ReaderExportButton` 的 `labels`（导出三项）；`ReaderEmpty` / `ReaderError` 的标题、说明与 `retryLabel` 由调用方传入 |
  | `Breadcrumb` / `SeriesNav` | `label`；`SeriesNav` 的 `previous.label` / `next.label` | nav 的可读名称（「面包屑」「系列导航」）与方向标签（「上一篇」「下一篇」） |
  | `Pagination` | `labels`（`nav`、`previous`、`next`、`page(n)`） | 分页 nav 名称、上一页 / 下一页文字与页码的可读名称 |
  | `LinkCardGrid` / `LinkList` | `title`；`LinkList` 的 `viewAll.label` | 区块标题与「查看全部」锚文本；各链接的锚文本取目标页 `titleMain` / `anchorShort` |
  | `LanguagePrompt` | `labels`（`region`、`message`、`action`、`close`） | 区域名称、一句话提示、链接文字与关闭按钮名称，全部用**建议语言**书写（`apps/web` 传 `m.*({}, { locale: 目标语言 })`） |
  | `LanguageMenu` | `label`；`items[].label` | 触发器的可读名称（「语言」）与各语言的自称 |
  | `EmptyState` / `ErrorState` / `SkeletonGroup` | `title`（`description` 可选）；`ErrorState` 的 `retry.label`；`SkeletonGroup` 的 `label` | 空状态与错误块的一句话与说明、重试按钮文字、加载容器给读屏的说明（「正在加载报告」） |
  | 业务界面组件（8.6） | `label` / `labels` 等 | 见 [6.1](#61-业务界面组件) 接口表 |

  新组件引入新的可读文字时，同步更新本表与 `packages/ui/UPSTREAM.md`。
  `labels` 对象可以内联传入（`labels={{ … m.*() … }}`）：不会导致重新挂载，Command Menu 内部另按字段稳定引用；
  放在频繁重渲染的组件里时可提到 `useMemo` 中减少子组件渲染。
- **图标**：业务页面从 `@saas/ui/icons` 按名称导入（如 `import { Folder } from '@saas/ui/icons'`），传给组件的图标槽位
  （`Button` 的 `leadingIcon`、`SidebarMenuButton` / `TabsItem` / `CommandMenu` 条目的 `icon` 等）；apps 不直接依赖
  lucide-react（`pnpm check:deps`）。入口只登记常用图标，项目需要更多时在 `packages/ui/src/project/` 中再导出。
  组件内部的图标槽位（`UiRoot` 的默认图标表，会进入首页包）目前 10 个；**超过约 15 个或首页 JS 增量超过 5 KB 时**，
  改为各组件自带回退图标、只在 `UiRoot` 传入替换项，不再扩充默认表。
- **通知（Toast）**：`toast()` 来自零依赖的 store（`toast-store.ts`），任何地方都可调用；`<Toaster />` 含动效库
  （约 44 KB gzip），只在 app / admin 布局中用 `React.lazy` 挂载一次，**不放进根布局**，营销页不加载：

  ```tsx
  const Toaster = lazy(() => import('@saas/ui').then((ui) => ({ default: ui.Toaster })))
  // 布局中：<Suspense fallback={null}><Toaster labels={{ region: m.…(), announcement: m.…(), close: m.…() }} /></Suspense>
  ```
- **侧边栏**：`collapsible="icon"`（收起为图标栏）时每个 `SidebarMenuButton` 都必须传 `icon`，收起后名称由 Tooltip
  显示（`tooltip` 省略时取行内文字）；默认 `offcanvas`。快捷键 `shortcut` 默认关闭，需要时显式传入（如 `"["`）；
  嵌入式预览等区域可加 `data-keyboard-scope` 属性，焦点在其中时外层侧栏的快捷键不响应（受支持的属性）。
  折叠状态由布局在 `onOpenChange` 中写 cookie、服务端读回 `defaultOpen`（tasks 8.3）。
  `SidebarProvider` 的 `widthIcon` 设图标栏宽度（工作台用 4rem）；移动抽屉里点击同页链接后自动关闭，焦点回到打开抽屉的按钮
  （`<Sidebar closeOnNavigate={false}>` 关闭此行为）。收起时才显示 / 隐藏的自定义内容用 `in-data-[collapsible=icon]:` 变体，
  只在抽屉里显示的内容用 `in-data-[mobile=true]:` 变体。
- **命令面板**：键帽按平台显示 ⌘ 或 Ctrl；SSR 首帧无法得知平台，需要时在布局中用
  `<CommandMenuPlatform mac={…}>` 包裹，`mac` 取自请求头 `Sec-CH-UA-Platform` 或 User-Agent，避免水合后键帽变宽。
- **浮层层级**：自定义吸顶、遮罩与弹层用 `--z-*` 变量，不写任意 `z-[…]`。
- **语言提示条与切换菜单（multilingual-seo）**：`LanguagePrompt` 是纯展示的固定浮层（桌面右下 360px、手机左右 12px），
  叠在右下浮动组（主题切换、Ask AI）上方 12px，底部距离取 body 上的 `--floating-stack-height`（右下浮动组从视口底部算起的总高度，
  由应用按实际控件设置，模板在 `apps/web/src/styles/app.css`），不写死像素；进入 / 退出用 `animate-float-enter` / `animate-float-exit`，
  减少动态效果时 `motion-reduce:animate-float-fade-in` / `-fade-out`。何时挂载、候选语言与关闭记录由应用负责，水合后才挂载，
  不进入服务端 HTML（带 `data-language-prompt`，链接检查据此断言）。`LanguageMenu` 是语言切换器：触发器外观同 `SelectTrigger`，
  菜单项是普通 `<a href hreflang>`（当前项 `aria-current="page"` 与勾选），只传本页真实存在的语言版本；触屏行高 44px。
  设计稿见原型索引 multilingual-seo 一行，预览 `/dev/ui#marketing`。
- **页面状态（add-ui-state-components）**：空、加载、错误用 `EmptyState`、`Skeleton` / `SkeletonGroup`、`ErrorState`
  （主入口导出，可摇树，不进首页包），何时用哪一个见 [6.4](#64-页面状态)。外观以设计稿 D5（原型索引「页面状态组件」一行）为准，
  预览 `/dev/ui#page-states`。
  - `size`：`page`（默认）用于整页，上下 64、左右 24（< 640px 为 48 / 16），标题为 h2、`text-title`，说明到操作 24；
    `inline` 用于卡片与表格内，上下 32、左右 16，标题为 h3、`text-subtitle`，说明到操作 16。所在区块的标题层级不同时传
    `headingLevel`（1–6，只改层级，字号仍随 `size`）。组件不画边框与底色，表格内由调用方在外层加 `border-t` 与表头分隔。
  - 图标只传组件（如 `icon={FileText}`，从 `@saas/ui/icons` 导入），图标容器（`--chat-fill` 底、圆角与尺寸）由组件内置；
    `ErrorState` 的图标固定为 circle-alert，重试按钮图标为 rotate-cw，两者都经 `UiRoot` 的图标表（可替换），只有错误图标用危险色。
  - `EmptyState` 的 `action` 只接受一个元素：首次使用的整页空用主要按钮（可带 `leadingIcon`），卡片与表格内用
    `<Button variant="outline" size="sm">`（触屏上外观不变、点击区域扩到 44，见本节「触控目标」）；筛选无结果一律是描边的「清除筛选」。
    次要链接写进 `description`。
  - `ErrorState` 的 `retry={{ label, onRetry, busy }}` 渲染描边重试按钮（带 rotate-cw），`busy` 时沿用 `Button` 的 `loading`
    （转圈、禁用、宽度不变）；重试没有意义时（无权限、已删除）不传。交互后才出现的错误传 `announce`（`role="alert"`），
    页面加载时就显示的错误不传。
  - `Skeleton` 纯装饰（`aria-hidden`），尺寸由调用方用 token 工具类给（如 `className="h-4 w-2/3"`）；`shape` 为 `line`（默认，
    圆角 6，高度随所替代的文字：body 16、caption 12、title 20–22）、`block`（圆角 8，按钮、图片、图表）、`circle`（头像）。
    底色 `bg-active`，`motion-safe:animate-pulse`（2 秒），减少动态效果时静止。骨架外层必须有一个 `SkeletonGroup`
    （`role="status"`，`label` 为可读名称；不带 `aria-busy`，组件加载完成即卸载，需要时由调用方把 `aria-busy` 放在被加载的区域上）；
    按最终布局摆放，表格保留真实表头、表体 5 行、行高与真实行相同。

    ```tsx
    <SkeletonGroup label={m.reports_loading()}>
      <div className="flex flex-col gap-3 p-5">
        <Skeleton className="h-5 w-2/5" />
        <Skeleton className="h-4 w-full" />
      </div>
    </SkeletonGroup>
    ```
- **弹层与底部面板**：触发按钮旁的非模态内容（列表、说明、轻量操作）用 `Popover`（`role="dialog"`，Escape / 点击外部关闭，
  焦点回到触发按钮；菜单项里不能再放按钮时不用 Dropdown）；手机上的对应形态用 `Sheet side="bottom"`（模态、锁定焦点，
  触控目标 ≥ 44px）。同一入口按 md 断点在两者之间切换时，打开期间不切换（见通知铃铛 `features/notifications/bell.tsx`）。
- **公开页内链（seo-internal-linking）**：`Breadcrumb`、`Pagination`、`LinkCard` / `LinkCardGrid` / `SeriesNav`、`LinkList`
  只输出真实 `<a href>`（链接检查只计入 `<a href>`），需要客户端导航时传 `renderLink={({ href, ...props }) => <Link to={href} {...props} />}`，
  渲染结果必须仍是带 href 的 `<a>`。外层带 `data-link-zone`（面包屑 `nav`、系列 `series`、相关 `related`、同组 `siblings`，`zone` 可覆盖，
  `null` 不输出）；同组区块的 `LinkList` 传 `group`（页面的 group key），外层输出 `data-link-group`，链接检查据此识别声明了 group 的详情页；当前页（面包屑当前项、分页当前页码）不是链接，带 `aria-current="page"`；数据为空的区块整块不渲染。
  设计稿与区块顺序见原型索引「公开页内链区块」一行，预览 `/dev/ui#linking`。
- **长文阅读器（tasks 8.4）**：从子路径 `@saas/ui/reader` 导入（依赖 react-markdown 等，约 56 KB gzip，不在 `@saas/ui`
  主入口中），页面用 `React.lazy` 按需加载，构建时形成独立分包，不进入首页包（`apps/web` 的 `pnpm build` 末尾由
  `scripts/check-home-bundle.mjs` 检查首页静态依赖闭包）：

  ```tsx
  const Reader = lazy(() => import('@saas/ui/reader').then((m) => ({ default: m.Reader })))
  ```

  路由文件中不被拆分的部分（`validateSearch`、`loader` 等）不要从导入了阅读器的模块取常量，否则会把阅读器静态带进入口包。
  - 安全：原始 HTML 一律丢弃，元素按白名单渲染；链接只允许 http、https 与站内地址（`javascript:`、`data:` 等渲染为纯文本，
    自动链接与引用式链接同样处理），外链新窗口打开并带 `rel="noopener noreferrer"`；图片按 `images`：`same-origin`
    （默认，只显示站内相对地址）、`all`（另允许 http/https）、`none`。正文开头与 `title` 相同的一级标题会被去掉。
  - 目录取正文的二、三级标题（空标题与脚注不计入，重复标题的 id 依次加后缀）；宽屏左侧吸顶目录，窄屏（< lg）为折叠下拉。
    状态用 `status`（`ready` / `loading` / `empty` / `error`），空与错误内容用 `ReaderEmpty`、`ReaderError`；
    `footer` 是正文后的插槽（嵌入式对话或悬浮提问入口，tasks 8.6）。每种状态恰好一个 h1。
  - **两种顶栏用法**：独立页面用自带顶栏（默认，含标题、导出按钮、阅读进度，`leading` 放面包屑 / 返回按钮，`actions` 放其他操作）；
    放进已有顶栏的外壳（如工作台）时传 `bar={false}`，用同一个控制器把进度条与导出按钮放进外壳顶栏：

    ```tsx
    const reader = useReaderController()
    // 外壳顶栏：<ReaderExportButton controller={reader} labels={…} /> 与
    //           <ReaderProgress controller={reader} label={…} className="absolute inset-x-0 -bottom-px" />
    <Reader controller={reader} bar={false} title={…} markdown={…} labels={…} />
    ```

    `bar={false}` 时阅读器按所在滚动容器（或页面）顶部计算吸顶与当前节，外壳顶栏应位于该滚动容器之外。
  - 导出 PDF 默认调用浏览器打印；服务端生成 PDF 由项目 `registerPdfExporter(({ title, markdown, exportContext }) => …)` 注册
    （`registerPdfExporter` 零依赖，从 `@saas/ui` 主入口导出），注册后导出按钮变为「浏览器打印 / 服务端生成」菜单，未注册时
    不显示服务端选项；`exportContext` 由 Reader 属性原样传入（如报告 id）。阅读器不改地址栏 hash（TanStack Router 会把
    `history.replaceState` 当作导航并重跑 beforeLoad / loader），需要时在 `onSectionChange(id)` 中按应用的路由方式处理。
  - 打印隐藏阅读器顶栏、目录、进度条、导出按钮与 `footer`，二级标题从新页开始，深色主题在打印期间临时切为浅色；
    **阅读器之外的页面框架（侧边栏、悬浮控件）需自行加 `print:hidden`**，外层滚动容器在打印时应取消固定高度与 `overflow`，
    否则只打印可见部分。

已接入：Button、Input、Textarea、Select、Combobox、Checkbox、RadioGroup、Switch、Badge、Tooltip、Tabs、Dropdown（菜单）、Collapsible、
Command Menu、Dialog、AlertDialog、Popover、Sheet、Toast、Sidebar、Card、Alert、Separator、Label、ScrollArea、DataTable、Form、
Breadcrumb、Pagination、LinkCard（含 LinkCardGrid、SeriesNav）、LinkList（公开页内链，见下文）；Reader 系列经 `@saas/ui/reader` 子路径；
业务界面组件（8.6）见 [6.1](#61-业务界面组件)；LanguagePrompt、LanguageMenu（multilingual-seo）；
EmptyState、Skeleton / SkeletonGroup、ErrorState（页面状态，见 [6.4](#64-页面状态)）。
`Toaster` 含动效库（约 44 KB gzip），只在需要的页面挂载，不放进根布局；以后全站使用时按需动态加载。缺少的组件先在 `packages/ui` 补齐（模板）或在 `packages/ui/src/project/` 补齐（项目），
再实现页面，不在页面里临时写一个。

### 4.1 替换原生控件

存量的原生 `<select>`、`confirm()` 与 admin 私有控件按本节逐处替换；待替换位置以
`scripts/check-ui.allow.json` 的 `pendingReplacement` 为准（原生 select 在各功能目录，`window.confirm` 只剩
`features/workspace/components.tsx` 两处）。样例：`apps/web/src/features/ai/admin-model-editor.tsx`（Select 的各种变体）、
`apps/web/src/routes/admin/credits.tsx`（AlertDialog、Textarea），对应 e2e 为 `apps/web/e2e/admin-models.spec.ts`、
`admin-model-params.spec.ts`、`admin-credits.spec.ts`。

每处替换的收尾：

1. 从 `scripts/check-ui.allow.json` 的 `pendingReplacement` 删除该处登记（同一文件的条目全部清除后删掉整个键），
   运行 `pnpm check:ui`。
2. 查找并更新依赖原生控件的测试：
   `git grep -nE "selectOption|on(ce)?\('dialog'|option\[value|tagName" -- apps/web/e2e apps/web/e2e-live`
   （包含 `e2e/staging-acceptance`），以及该组件的单元测试（见下文「测试」）。
3. 只改控件本身与必需的标签结构；页面布局、文案和业务逻辑不顺带调整。

#### Textarea

admin 页面把 `Textarea` 的导入从 `features/admin/ui.tsx` 改为 `@saas/ui`，属性不变。组件自带高度（3 行起随内容
增高到 10 行后滚动）与字号，去掉 `md:text-sm`、`min-h-*` 等尺寸类，保留 `font-mono` 这类语义类。

#### Select

导入 `Select, SelectContent, SelectItem, SelectTrigger`（分组另加 `SelectGroup, SelectLabel, SelectSeparator`）。

| 原生写法 | 替换为 |
|---|---|
| `<select value={v} onChange={(e) => f(e.target.value)}>` | `<Select value={v} onValueChange={f}>` |
| `value`、`defaultValue`、`disabled`、`required`、`name` | 放在 `Select` 上 |
| `id`、`aria-label`、`aria-describedby`、`aria-invalid`、`onBlur`、宽度类 | 放在 `SelectTrigger` 上；触发器默认最小宽度 160px（compact 128px），放进比它更窄的 grid / flex 列时传 `className="min-w-0"` |
| 展开的属性对象（`{...common}`、`{...field('x')}`） | 拆开：`value`/`disabled`/`required`/`name` 给 `Select`，`id`/`aria-*` 给 `SelectTrigger`，`onChange` 改写为 `onValueChange` |
| `<option value={x}>文字</option>` | `SelectContent` 内的 `<SelectItem index={i} value={x}>文字</SelectItem>` |
| `<option disabled>` | `<SelectItem disabled>`，仍占一个 `index` |
| `<optgroup label="…">` | `<SelectGroup><SelectLabel>…</SelectLabel>…</SelectGroup>`，组间可放 `<SelectSeparator />` |
| 原生 select 上的 `rounded-md border p-2` 等外观类 | 删除 |

基本形态（受控、值总是存在）：

```tsx
<div className="grid gap-2">
  <label className="font-medium text-sm" htmlFor={`${idPrefix}-mode`}>
    {m.admin_pricing_mode()}
  </label>
  <Select disabled={disabled} value={draft.mode} onValueChange={(mode) => set({ mode: mode as Mode })}>
    <SelectTrigger id={`${idPrefix}-mode`} className="w-full" placeholder={m.admin_pricing_mode()} />
    <SelectContent>
      <SelectItem index={0} value="per_call">{m.admin_per_call()}</SelectItem>
      <SelectItem index={1} value="token">{m.admin_per_token()}</SelectItem>
    </SelectContent>
  </Select>
</div>
```

规则：

- **index**：`SelectContent` 内从 0 起按渲染顺序连续编号，跨分组不重置；`SelectLabel`、`SelectSeparator` 不占编号。
  静态列表手写 0、1、2；动态列表先 `filter` 成最终数组，再用 `map((item, index) => …)` 的下标（不要用过滤前数组的
  下标）。条件渲染的选项（`{cond && <option …>}`）先组成数组再 `map`，不要手写会跳号的下标。分组时在渲染函数里
  累计计数，每次渲染从 0 开始：

  ```tsx
  function PlanOptions({ groups }: { groups: PlanGroup[] }) {
    let index = 0
    return (
      <SelectContent>
        {groups.map((group) => (
          <SelectGroup key={group.id}>
            <SelectLabel>{group.label}</SelectLabel>
            {group.items.map((item) => (
              <SelectItem key={item.id} index={index++} value={item.id}>
                {item.label}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    )
  }
  ```
- **取值必须是非空字符串**：Radix 遇到 `value=""` 的选项会抛错。数字、布尔等非字符串值转成字符串（如枚举用
  `String(i)` 作值、读回时 `enum[Number(v)]`）。原生的空值选项按语义选一种处理：
  - **必填，或选后不需要再清空**（「请选择…」「Choose a payment」）：删除该 `<option>`，文字改作 `SelectTrigger`
    的 `placeholder`；值为 `''` 时触发器显示占位文字。例：models.tsx 的服务商（`m.admin_choose_a_provider()`）。
  - **可选，且需要能选回空值**（「默认 / 全部 / 无」，parameter-form 的非必填参数与文件选择）：保留这一项，值用
    占位值 `'__default__'`，读写时换回 `''`（或 `undefined`）。常量放在页面已导入的 feature 模块里并导出，
    e2e 按值选择时导入同一个常量（路由文件不导出非路由内容）：

    ```tsx
    // features/ai/admin-model-params.ts
    export const DEFAULT_CHARGE_ON = '__default__'
    export const CHARGE_ON_VALUES = ['any_output', 'success'] as const

    // 页面
    <Select
      value={CHARGE_ON_VALUES.some((v) => v === draft.chargeOn) ? draft.chargeOn : DEFAULT_CHARGE_ON}
      onValueChange={(value) => set({ chargeOn: value === DEFAULT_CHARGE_ON ? '' : value })}
    >
      <SelectTrigger id={…} className="w-full" placeholder={m.admin_default()} />
      <SelectContent>
        <SelectItem index={0} value={DEFAULT_CHARGE_ON}>{m.admin_default()}</SelectItem>
        <SelectItem index={1} value="any_output">{m.admin_any_output()}</SelectItem>
        <SelectItem index={2} value="success">{m.admin_success()}</SelectItem>
      </SelectContent>
    </Select>
    ```
- **值必须在选项里**：原生 select 的值不在选项中时显示第一项，Select 的触发器会是空白。动态选项先校验再传值：
  `value={options.some((o) => o.id === v) ? v : ''}`（值为 `''` 时显示 placeholder）。需要特别处理的：
  `routes/app/$slug/billing.tsx` 的 `priceId`（切换支付方式后可能不在新列表里）、`features/ai/model-picker.tsx`
  的 `value ?? models[0]?.id`（`value` 可能是已下架的模型）、`features/ai-media/parameter-form.tsx` 的文件选择
  （文件可能还未就绪）。样例：models.tsx 的服务商
  `value={mediaProviders.includes(draft.provider) ? draft.provider : ''}`。
- **placeholder 必传**：有「请选择…」文案就用它；值总是存在的选择框传字段标签的文案（如 `m.admin_kind()`）。
- **文案来源**：跟随该页面现有方式。页面用 `m.*()` 时复用或新增 `apps/web/messages/{en,zh}/<feature>.json`
  （后台页面为 `apps/web/messages-admin/{en,zh}/<feature>.json`）中的键（两种语言同时加）；通用的「取消」用 `m.common_cancel()`。页面仍是英文字面量的（如
  `features/workspace/components.tsx`），沿用同风格字面量，不在替换时顺带国际化。
- **标签与外层元素**：触发器是 `<button>`，不要放进 `<label>` 里。把 `<label …>文字 <select …/></label>` 改为上面的
  「`div` + 兄弟 `label htmlFor` + `SelectTrigger id`」结构：原 label 的布局类（`grid gap-2`）留在 `div`，文字类
  （`font-medium text-sm`）留在 `label`；admin 表单也可用 `features/admin/ui.tsx` 的 `Field`。原来没有 id 的用
  `useId()` 生成；只有 `aria-label`（无可见标签，如语言切换）的把 `aria-label` 放到 `SelectTrigger`。
  `SelectTrigger` 最外层是块级 `<div>`，外层不能是 `<p>`、`<label>`、`<span>`，否则 SSR 水合报错：原来包在
  `<p>` 里的（如 `features/settings/account-sections.tsx`、`features/ai/model-picker.tsx`）改为 `<div>`，包在带
  样式的 `<label>` 里的（如 `features/i18n/language-controls.tsx`）把该 `label` 改为 `div` 并保留其类名。
- **宽度**：触发器默认最小 160px、随内容变宽；与输入框并排或同列的表单字段加 `className="w-full"`。
- **禁用**：外层 `<fieldset disabled>` 不会进入 Select 的状态，fieldset 在水合后仍会禁用的（如请求进行中），
  需要同时给 `Select` 传 `disabled`（样例：models.tsx 把编辑器的 `disabled` 传给每个 Select，并给
  `ParamsSchemaEditor` 加了 `disabled` 属性）。只在水合前禁用的 fieldset（如 `HydratedControls`）不需要传；
  原来直接写在 `<select>` 上的 `disabled={!ready}`、`disabled={pending}` 照搬到 `Select`。
- **选择后触发动作**（切换空间、修改成员角色、切换语言）：在 `onValueChange` 中执行原 `onChange` 的逻辑。`value`
  继续由当前状态或服务端数据驱动，失败时不改它，触发器自然显示原值；进行中用 `disabled` 防止重复触发。
  选后执行但不保留选择的「动作型」选择框固定 `value=""` 并给 `placeholder`（样例：models.tsx 的参考模板）。
- **表单提交**：
  - 受控且提交时从 state 读取（大多数页面）：不需要 `name`，也不写隐藏 input。
  - 依赖 `FormData` 或非受控：`Select` 放在 `<form>` 内并传 `name`（非受控时用 `defaultValue`），Radix 会自动
    渲染一个隐藏的原生 `<select aria-hidden>` 承载 `name`、值与 `required`，`FormData` 能读到；不要再手写
    `<input type="hidden">`，否则同名字段会出现两次。
  - `required`：保留在 `Select` 上（表单内会触发原生校验），但浏览器提示定位在隐藏元素上，提交处理中原有的
    空值检查保留（或在未选择时禁用提交按钮）。
  - TanStack Form（现有代码用 `form.Field`）：值同样受控；下例的空值是「跟随默认」，用占位值常量 `LOCALE_DEFAULT`
    （`'__default__'`）：

    ```tsx
    <form.Field name="locale">
      {(field) => (
        <div className="grid gap-2">
          <Label htmlFor={field.name}>{copy.locale}</Label>
          <Select
            value={field.state.value || LOCALE_DEFAULT}
            onValueChange={(v) => field.handleChange(v === LOCALE_DEFAULT ? '' : v)}
          >
            <SelectTrigger
              id={field.name}
              onBlur={field.handleBlur}
              aria-describedby={`${field.name}-errors`}
              placeholder={copy.localeDefault}
            />
            <SelectContent>…</SelectContent>
          </Select>
          <FieldErrors id={`${field.name}-errors`} errors={field.state.meta.errors} />
        </div>
      )}
    </form.Field>
    ```
- **服务端渲染与 `valueLabel`**：Radix 要到客户端才把选中项文字放进触发器，SSR 与水合前触发器为空（隐藏的原生
  select 也没有选项）。公开或预渲染页面（`routes/pricing.tsx`、`features/i18n/language-controls.tsx`）以及任何
  水合前禁用的选择框（`disabled={!ready}`、`HydratedControls` 内）必须给 `SelectTrigger` 传 `valueLabel`，从渲染
  选项的同一份数组算出，并加 `className="w-full"` 或固定宽度，避免水合后宽度跳动；`disabled={!ready}` 保留在
  `Select` 上。后台与登录后页面的其他选择框可以不传。

  以 `routes/pricing.tsx` 的支付方式为例（该页仍用英文字面量，选项文字与原 `<option>` 一致）：

  ```tsx
  const providerId = useId()
  const current = catalog.providers.find((p) => p.id === provider)
  const providerLabel = (p: (typeof catalog.providers)[number]) =>
    p.available ? p.id : `${p.id} — unavailable`

  <div className="grid gap-2">
    <label htmlFor={providerId}>Payment method</label>
    <Select value={current ? provider : ''} disabled={!ready} onValueChange={setProvider}>
      <SelectTrigger
        id={providerId}
        className="w-full"
        placeholder="Payment method"
        valueLabel={current ? providerLabel(current) : undefined}
      />
      <SelectContent>
        {catalog.providers.map((p, index) => (
          <SelectItem key={p.id} index={index} value={p.id} disabled={!p.available}>
            {providerLabel(p)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  </div>
  ```
- **测试**：
  - e2e：`selectOption` 改用 `apps/web/e2e/select.ts` 的 `chooseOption(trigger, '选项文字')`，触发器按可访问名称
    定位：`form.getByRole('combobox', { name: 'Pricing mode', exact: true })`。水合前点击无效，函数会重试到列表
    展开，原来为等水合而包的 `expect.poll` 可以去掉。只有取值的数据驱动脚本用 `chooseOption(trigger, { value })`
    （按 `SelectItem` 的 `data-value` 匹配，空值传页面导出的占位值常量）。`toHaveValue(x)` 改为
    `toHaveText('选项文字')`；`locator('option[value=…]')` 计数改为判断触发器存在或打开后计 `getByRole('option')`；
    `tagName` 为 `SELECT` 的断言改为 `BUTTON`。
  - `apps/web` 单元测试在 node 环境用 `renderToString`：只能断言 `role="combobox"`、id / `aria-label`、
    占位文字（值为空时）、传了 `valueLabel` 时的选中文字以及表单内隐藏 `<select name>` 的存在；选项列表不在 SSR
    输出里，改为测试生成选项的纯函数，或移到 e2e。
- **已知限制**（后续处理，替换时不用绕开）：触发器上的 `onBlur` 在打开弹层时就会触发（焦点移入列表），校验配在
  `onBlur` 上时会提前显示错误；语言切换替换后外层 `div` 与触发器各有一层边框，后续去掉外层边框。

#### Checkbox

用 `@saas/ui` 的 `Checkbox` 替换 `CheckboxField`。受控值保持 `checked={value}`，回调改为
`onCheckedChange={setValue}`（参数是 boolean，不再读取 `event.target.checked`）。

```tsx
<Label htmlFor="registration-enabled" className="font-normal text-sm leading-normal">
  <Checkbox id="registration-enabled" checked={enabled} onCheckedChange={setEnabled} />
  {m.admin_registration_enabled()}
</Label>
```

`Label` 的文字保持原可访问名称，`htmlFor` 与 Checkbox 的 `id` 一致；整行标签仍可点击。
重复列表的 id 要包含记录标识。需要禁用时保留原 `disabled` / `fieldset disabled`。

依赖 `FormData` 时，把 Checkbox 放在 `<form>` 内并保留 `name` / `value`（非受控用 `defaultChecked`）。
Radix 会生成携带相同 `name` / `value` 的隐藏 checkbox：未勾选不提交，勾选且未指定 `value` 时提交 `"on"`；
服务端原解析不变，不再手写隐藏 input。提交时从 state 读取的受控表单无需添加 `name`。
e2e 用 `getByRole('checkbox', { name: '原标签文字', exact: true })` 勾选，并验证保存后的业务状态。

#### AlertDialog（替换 `confirm()`）

整页（或整个列表）只放一个受控确认框，不要在每行各放一个：行内按钮只记录目标并打开。`open` 与目标分开保存，
关闭后目标保留到退场动画结束，说明文字不会在淡出时变空。

```tsx
const [revokeOpen, setRevokeOpen] = useState(false)
const [revokeTarget, setRevokeTarget] = useState<Row | null>(null)

// 行内按钮（替换 `if (window.confirm(…)) void run(row)`）
<Button
  type="button"
  variant="outline"
  onClick={() => {
    setRevokeTarget(row)
    setRevokeOpen(true)
  }}
>
  {m.admin_revoke_batch()}
</Button>

<AlertDialog
  open={revokeOpen}
  onOpenChange={(open) => {
    if (!busy) setRevokeOpen(open) // 请求进行中忽略 Escape
  }}
>
  <AlertDialogContent>
    <AlertDialogHeader>
      <AlertDialogTitle>{m.admin_revoke_batch_confirm_title()}</AlertDialogTitle>
      <AlertDialogDescription>
        {m.admin_revoke_batch_confirm_description({ batchId: revokeTarget?.id ?? '' })}
      </AlertDialogDescription>
    </AlertDialogHeader>
    <AlertDialogFooter>
      <AlertDialogCancel disabled={busy}>{m.common_cancel()}</AlertDialogCancel>
      <AlertDialogAction
        variant="destructive"
        loading={busy}
        onClick={(event) => {
          event.preventDefault() // 阻止立即关闭，等请求结束再关
          void confirmRevoke()
        }}
      >
        {m.admin_revoke_batch()}
      </AlertDialogAction>
    </AlertDialogFooter>
  </AlertDialogContent>
</AlertDialog>
```

按原调用的结果展示方式选一种 `onClick` 写法：

- **结果显示在页面状态行**（原代码 `confirm` 后调用的函数自己设置 message / error，样例 credits.tsx）：
  ```tsx
  async function confirmRevoke() {
    if (!revokeTarget || busy) return
    await submit(/* 原 confirm 之后的调用，参数取自 revokeTarget */)
    setRevokeOpen(false) // 成功失败都关闭，结果由页面原有的 role="status" / 错误区域展示
  }
  ```
- **错误显示在对话框内**（失败后让用户在原处重试）：增加 `const [confirmError, setConfirmError] = useState('')`，
  打开时清空；失败时 `setConfirmError(…)` 且不关闭，成功时 `setRevokeOpen(false)`；在 `AlertDialogHeader` 之后放
  `{confirmError ? <p role="alert" className="text-destructive text-sm">{confirmError}</p> : null}`。
- **不需要等待**（原代码 `confirm` 后同步执行或不关心结果）：`AlertDialogAction` 不调用 `preventDefault()`，
  `onClick={() => run(target)}`，对话框随点击关闭；`busy`、`loading` 不需要。

同一列表有多种需要确认的动作（如成员行的「移除」与「转让所有权」）时，仍只放一个确认框，目标里带上动作，
标题、说明、按钮文字与 `variant` 按动作取；只有危险操作（删除、移除、撤销）用 `destructive`：

```tsx
type Pending = { action: 'remove' | 'transfer'; member: Member }
const [confirmOpen, setConfirmOpen] = useState(false)
const [pending, setPending] = useState<Pending | null>(null)
const copy = pending?.action === 'transfer'
  ? { title: 'Transfer ownership?', body: `${pending.member.name} becomes the owner.`, confirm: 'Transfer', variant: 'default' as const }
  : { title: 'Remove member?', body: `${pending?.member.name ?? ''} loses access to this workspace.`, confirm: 'Remove', variant: 'destructive' as const }
// 行内：onClick={() => { setPending({ action: 'remove', member: m }); setConfirmOpen(true) }}
// AlertDialogTitle/Description/Action 分别用 copy.title、copy.body、copy.confirm，Action 传 variant={copy.variant}
```

规则：

- **文案**：原 `confirm('…?')` 拆为标题（简短的问句，如「撤销剩余积分？」）与说明（对象名称与后果，如批次号、
  「此操作无法撤销」）；确认按钮文字用动作动词（通常与行内按钮相同），取消用 `m.common_cancel()`（英文字面量
  页面用 `'Cancel'`）。删除、撤销、移除等危险操作用 `variant="destructive"`。文案来源规则同 Select。
- **焦点返回**：组件记录打开前获得焦点的元素并在关闭后归还，前提是该元素在对话框打开期间没有被重新挂载。
  `DataTable` 按函数调用渲染单元格（tasks 4.2 已在组件内根治），`columns` 每次渲染新建也不会替换行内按钮，
  不需要为此 `useMemo` 列定义（`packages/ui/test/data-table.test.tsx` 覆盖）。非 DataTable 的列表保持行 `key`
  稳定即可。确认后所在行被删除时焦点落到 `body`，属已知限制。
- **防重复**：组件在退场期间吞掉按钮点击；异步时再用 `busy` 守卫函数入口，并给确认按钮 `loading`、取消按钮
  `disabled`。
- **测试（e2e）**：删除 `page.once('dialog', (d) => d.accept())` / `page.on('dialog', …)`，改为点击触发按钮后
  操作对话框；原 `dialog.dismiss()` 改为点「取消」，并断言没有发生写入：

  ```ts
  await row.getByRole('button', { name: 'Revoke batch' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Revoke the remaining credits?' })
  await dialog.getByRole('button', { name: 'Revoke batch', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  ```

## 5. 动效与减少动态效果

- 动效只在 `@saas/ui` 组件内部实现，档位取 `packages/ui/src/lib/springs.ts` 的 `spring.fast` / `moderate` / `slow`
  （移动的东西越大越慢），不手写时长；退出用对应档位的 `.exit`。
- `UiRoot` 以 `MotionConfig reducedMotion="user"` 包裹：系统开启「减少动态效果」时去掉位移与布局动画，
  只保留淡入淡出或直接切换。纯 CSS 动画用 Tailwind 的 `motion-reduce:` 变体降级。
- 右下浮层（语言提示条）的纯 CSS 进入 / 退出：`animate-float-enter`（160ms，淡入并上移 8px）、`animate-float-exit`（120ms，
  淡出并下移 4px），对应 `spring.moderate` 的进入 / 退出档位；减少动态效果时用只有不透明度的 `animate-float-fade-in` / `-fade-out`。
- 营销页优先用 CSS 过渡；`motion` 只随交互组件按需加载，不进入营销首屏。新增动效区块须保持营销页
  Lighthouse SEO 与可访问性分数不下降，并在数据库不可用时仍可预渲染。

## 6. 页面模式

| 模式 | 组成 | 状态 |
|---|---|---|
| 工作台 | 侧边栏（分组由项目注册、可折叠、手机抽屉、底部升级与个人菜单），与顶部布局经 `ui.appLayout` 二选一 | 现有（tasks 8.3），见下文 |
| 后台列表 | `DataTable` + `adminListSearch` / `adminListPage`，筛选改变回第一页；批量操作传 `selection`（复选框列、表头全选本页、「已选 N 项」操作栏，选择状态由调用方持有，文案经 `labels` 传入）；排序在列上声明 `sortKey`，表传 `sort` / `onSortChange`，排序写进地址参数 `sort=<键>.<asc\|desc>`（`parseDataTableSort` / `formatDataTableSort`）由服务端排序，同列再点切换升降序、换列从降序开始；工具条按钮（导出等）传 `toolbarActions`；编号等次要列 `hideOnMobile`（< md 隐藏）；表头不换行，列多时横向滚动。后台列表在 < md 传 `mobileCard`，每行换成 `DataTableCard` 两行卡片（第一行邮箱等主信息一行省略加右侧金额，第二行时间与状态徽标），整张卡片打开详情面板（`features/admin/record-details.tsx`）或进入详情页，不横向滑动（设计师 2026-12-09）。筛选下拉没有「全部」项且未选值时显示占位文字、提交不带该参数 | 现有；行选择 add-media-studio（后台作品审核）；排序、工具条与窄屏列 admin-charts-console |
| 表单 | `useAppForm` + 字段组件，提交按钮 `SubmitButton`，错误用 `FieldErrors` | 现有 |
| 长文阅读 | `Reader`：安全 Markdown、自动目录、吸顶高亮、阅读进度、打印样式与导出 PDF（`registerPdfExporter` 扩展点），见 §4 | 已提供（tasks 8.4），预览 `/dev/ui#reader` 与整页 `/dev/ui/reader?state=ready\|empty\|loading\|error` |
| 营销区块 | 数据背书（未配置不渲染）、三步流程、编号产品矩阵、悬浮 AI 入口 | `apps/web/src/features/marketing/sections/`（`Stats`、`Steps`、`ProductMatrix`）与 `ai-entry.tsx`，内容来自 `template.config.ts` 的 `marketing` 段；入口叠在浮动主题切换上方，页脚内容盒距页面底部 136px；`/dev/ui#marketing` 预览 |
| 对话 | 对话页 `ChatThread` + `ChatComposer`（消息列 720px 居中、输入区固定底部、生成中上滑出现「回到最新」、状态只在变化时播报）；嵌入式 `SubjectChat` 在 `EmbeddedChat` 中（inline / panel，手机为底部抽屉） | 已提供（add-ai-chat-components），组件预览 `/dev/ui#chat` |
| 业务界面组件 | 推荐追问、消息评分、嵌入式对话、余额不足弹窗、预计消耗、会员锁定、每日领取 | 现有（tasks 8.6），接口见 [6.1](#61-业务界面组件) |

**AI 聊天组件（已确认，2026-11-14，OpenSpec change add-ai-chat-components）**：使用者确认三点——
① 移植 Fluid 的 AI 组件（`ChatMessage`、`ThinkingIndicator`、`ThinkingSteps`、`InputMessage`，Radix 版，MIT）并新增模板自写的
`ToolCall`，全部经 `@saas/ui/chat` 子路径导出（不进主入口与首页包），纯展示、文案由应用传入、不依赖 `ai` 包；
② 回复 Markdown（`ChatMarkdown`）复用阅读器的安全管线（丢弃原始 HTML、元素与链接协议白名单），不做语法高亮，代码块等宽 + 语言名 +
复制按钮，表格与代码块在块内横向滚动，回复中的图片只显示替代文字，流式时按块增量渲染；
③ 对话页与嵌入式 SubjectChat 都切换到这些组件，只保留 `EmbeddedChat` 一个嵌入式外壳。AI SDK `UIMessage` 的 parts 由
`apps/web/src/features/ai/message-parts.tsx` 分发，项目工具卡片在项目自有的 `message-parts.project.tsx` 中按工具名注册。
设计稿与已确认的偏离见原型索引「对话页」「嵌入式 SubjectChat」两行与该 change 的 design.md；选型对比见归档的 add-ui-design-system
`ai-components.md`。

**工作台（tasks 8.3）**：`template.config.ts` 的 `ui.appLayout` 取 `'sidebar'`（默认）或 `'topbar'`（原顶部布局，
结构不变），构建期决定。侧边栏布局在 `apps/web/src/features/app-shell/`：侧边栏在 surface-1，展开 248px、收起为 64px
图标栏，折叠状态存 cookie `app_sidebar`，服务端首屏按 cookie 渲染；内容区是 `SidebarInset` 的 8px 外边距
surface-2 + shadow-2 圆角面板，768px 以下侧边栏收为抽屉、面板铺满。导航条目用注册表登记，不改布局文件：

```ts
// apps/web/src/features/app-shell/nav.project.ts（项目自有）
export function registerProjectAppNav() {
  registerAppNav({
    group: 'content', // 固定分组 tools / content / settings，按此顺序显示，空分组不渲染
    items: [{ id: 'reports', label: m.reports_title, icon: Folder, to: '/app/$slug/reports', order: 10,
      visible: ({ role, readOnly, isPersonal }) => role !== 'member' }],
  })
}
```

模板条目在 `nav.default.ts` 的 `registerDefaultAppNav()`（可见性与原顶部布局一致）；项目条目写在项目自有的
`nav.project.ts` 的 `registerProjectAppNav()`（模板创建后不再修改），同 id 覆盖模板条目，`unregisterAppNav(id)` 移除；
`registry.ts` 每次加载先清空注册表再按序调用两者（热更新不残留旧条目）。`to` 取生成路由树中 `/app/$slug` 下的路由，
写错路径时类型检查失败。当前项取路径相同或位于条目之下、路径最长的条目（`exact` 只匹配相同路径）。
顶部布局保留原有链接，并在其后渲染项目新增的条目（模板条目 id 之外的）。
两种布局共用个人菜单 `account-menu.tsx`（个人资料与安全、退出登录）：侧边栏布局在底部，顶部布局在右上角铃铛旁。
布局登记在 `layouts.tsx` 的 `APP_LAYOUTS`（覆盖 `ui.appLayout` 全部取值），每个布局都要渲染个人菜单，由 `layouts.test.tsx` 检查。

顶部条的标题是页面 h1（默认为当前导航项名称），页面正文从 h2 开始，不再重复同名标题。页头带说明和主操作的页面
（agents 列表、对话页、agents 对话页、临时上下文对话页）由正文页头承担页面 h1，顶部条不出标题，由路由 `staticData.shellTitle` 声明：
`false` 时顶部条不出标题（对话页、agents 对话页、临时上下文对话页，含其不存在、令牌无效与已过期状态）；`'mobile'` 时顶部条标题只在 768px 以下显示，768px 以上由正文页头承担 h1，
页面在侧边栏布局下给正文页头加 `max-md:hidden`（agents 列表，设计稿 `agents/ListMobile.dc.html`）。`'mobile'` 按 CSS 断点切换，
服务端首屏与水合后一致；两个 h1 都在 DOM 中，任一宽度下只有一个可见，另一个 `display: none` 不进无障碍树。
其余页面的标题只在顶部条：有导航项的页面用默认标题；没有导航项的子页面（任务详情、支付状态（结账返回）、生成媒体）在路由
`staticData.shellPageTitle`（如 `() => m.media_tasks_detail()`）声明本页标题，服务端首屏即输出，水合前后一致、禁用脚本时也显示
（`shellPageTitle` 只决定文字，`shellTitle` 为 `'mobile'` 时同样按它取值）；正文不再渲染页面级标题。
顶部布局没有顶部条标题，每页由正文渲染唯一的 h1：上述标题只在顶部条的页面在正文写 `TopbarPageTitle`（只在顶部布局渲染，heading-lg 半粗），
原本没有页面标题的首页、创作、我的作品同样用它，文字取导航文案。
页面需要动态标题（如当前文档名、面包屑）、操作按钮或进度条
放进顶部条时渲染 `<AppShellBar title={…} actions={…} progress={…} />`（`features/app-shell/bar.tsx`）：内容经 portal
挂到顶部条 h1 内的标题插槽、操作插槽与底边进度条位置，**水合后才出现**（服务端首屏与水合前显示默认标题）；标题插槽有内容时
默认标题由 CSS 隐藏，页面卸载后自动恢复，同一页面可渲染多个 AppShellBar。固定的页面标题不用 AppShellBar，以免首屏先显示默认标题。
`useAppShellBarAvailable()` 为 false（顶部布局）时页面自行渲染工具条。打印时侧边栏、打开的抽屉、顶部条与通知入口隐藏，
面板去掉外边距与阴影，正文随文档流完整输出。顶部条与抽屉里的语言选择用 `LanguageControls placement="bare"`（无底色与阴影）；
`SidebarInset as="div"` 让顶部条不落在 `<main>` 地标里；`MenuItem` 的 `render`（如 `<Link to="/account" />`）让菜单项成为真实链接。
升级入口只对免费套餐空间的所有者 / 管理员显示（`getWorkspacePage` 返回 `planKey`）。

**通知铃铛（0.3.1，评审清单 #90，设计稿 `ui-review/Notifications*.dc.html`）**：顶部条（两种布局）右侧的铃铛，桌面为右缘对齐的
384px `Popover`，< md 为底部 `Sheet`；显示最近 5 条（点一条标为已读并跳到服务端校验的链接，行尾的勾只标已读）、全部标为已读、
正常 / 空 / 加载 / 错误（重试）四态。角标为未读数（> 99 显示 99+，0、加载中、出错时不显示）。铃铛与首页通知区共用
`NotificationsProvider`（`features/notifications/store.tsx`，在 `/app/$slug` 布局路由中按空间挂载一次，30 秒轮询一份数据）。
「查看全部通知」跳到工作台首页 `#notifications`，首页的通知折叠块读取锚点后展开并滚动到可见位置；侧边栏布局下还没有任何
通知时不渲染这个折叠块，其他页面的内容区不再有通知块。

每个页面都要设计并实现四种状态：正常、空、加载、错误，空、加载与错误的写法见 [§6.4 页面状态](#64-页面状态)；
在 390px 宽无横向滚动，浅色与深色均正确。文字按 [§6.2 多语言溢出](#62-多语言溢出) 处理。根布局与公开页面的数据读取失败时降级，不让整页报错。

### 6.1 业务界面组件

tasks 8.6 提供，设计稿为 `docs/design-system/prototypes/ui-review/` 的 Chat、ReaderMobile、Reader（内嵌卡片）、
Billing（`showInsufficient`、会员锁定卡片）与 Workbench（每日领取条）画板。全部为纯展示组件：属性进、回调出，
不请求数据、不判断权益，文案无默认值（`apps/web` 传 `m.*()`），浅色与深色均用 token 工具类。`/dev/ui` 的
「SuggestionChips · MessageFeedback · EmbeddedChat」与「InsufficientCreditsDialog · CreditEstimate · LockedFeature ·
DailyClaimNotice」两节用中性示例数据展示全部状态。

| 组件 | 主要属性 | 回调 | 行为 |
|---|---|---|---|
| `SuggestionChips` | `suggestions: readonly string[]`、`label`、`showLabel?`、`disabled?` | `onSelect(text)` | 为空不渲染；长问题换行，不撑出横向滚动 |
| `MessageFeedback` | `value: { rating: 'up' \| 'down'; comment: string \| null; reason?; shareConversation? } \| null`（按字段比较）、`labels`、`reasons?: { value; label }[]`、`shareLabels?: { label; description }`、`disabled?`、`actions?`、`meta?`、`commentMaxLength?` | `onChange(next \| null): Promise<void>` | 再次点击同一评分以 `null` 回调（撤销）；点踩展开文字反馈，提交后可「修改反馈」；传入 `shareLabels` 时表单中有「共享对话」Checkbox（默认不勾选，说明文字经 `aria-describedby` 关联，随表单提交，修改时带出、取消勾选再提交即撤回）；切到点赞时文字、原因与共享同意清空；乐观更新，reject 时回滚（表单开合一并复位，提交失败焦点回到文字框）并以 `role="alert"` 播报 `labels.failed`；反馈表单带 `data-escape-scope`，其中的 Esc 只收起表单 |
| `EmbeddedChat` | `variant?: 'inline' \| 'panel'`（默认 panel）、`labels`、`children`（消息、推荐问题等）、`footer?`（输入框）、`badge?`、`headerAction?`、`open?` / `defaultOpen?`、`showTrigger?` | `onOpenChange(open)` | `inline`（Reader 画板，8.4 使用）：≥ 768px 为正文流中的卡片，始终显示；`panel`：≥ 768px 为悬浮按钮 + 右侧非模态面板，页面仍可操作，Esc 只在焦点位于面板内时关闭，关闭时焦点原在面板内才还给悬浮按钮（或打开前的元素）。< 768px 两者都是悬浮按钮 + 模态底部抽屉（含 safe-area）。**面板 / 抽屉关闭时卸载 children**，对话状态（草稿、已加载消息）由调用方保存；打开期间断点变化不切换模态，关闭后再按新断点。`[data-escape-scope]` 内的 Esc 不关闭面板 |
| `InsufficientCreditsDialog` | `open`、`estimatedCredits`、`availableCredits`、`labels`、`fallbackFocus?` | `onOpenChange`、`onBuyPacks()`、`onSubscribe?()` | 显示预计消耗、当前余额（危险色）与差额；不传 `onSubscribe` 时只显示购买积分包；关闭后焦点回到打开前的元素，打开前焦点在 body 时交给 `fallbackFocus()` |
| `CreditEstimate` | `estimate: string \| null`、`balance?`、`insufficient?`、`hideIcon?`、`pendingLabel?` | — | `null` 显示估算中占位（`pendingLabel` 给读屏）；`insufficient` 用危险色并换成提示图标，带 `data-insufficient` |
| `LockedFeature` | `title`、`description`、`actionLabel`、`badge?`、`children?`（被锁功能预览） | `onUpgrade()` | 预览 `inert` 且点击被拦下，任何点击只触发 `onUpgrade`，不执行功能 |
| `DailyClaimNotice` | `status: 'available' \| 'pending' \| 'claimed' \| 'error'`、`title`、`description`、`labels`、`error?`、`compact?` | `onClaim?()`、`onDismiss?()` | 自动发放的项目不传 `onClaim`；`claimed` 显示徽标；`pending` 按钮忙碌；只有标题、说明与错误在 `role="status"` 内；< 640px 自动紧凑、按钮放不下时换行，`compact` 为强制紧凑 |
| `ChatMessage`（`@saas/ui/chat`） | `from: 'user' \| 'assistant'`、`status?: 'streaming' \| 'aborted' \| 'failed' \| 'incomplete' \| 'retrying'`、`statusLabel`（结束状态必填）、`statusDetail?`、`actions?`、`leading?`（头像旁，如推理按钮）、`avatar?`（`false` 不显示）、`entrance?`、`children` | — | 用户消息为右侧 `--chat-fill` 气泡（最宽 80%，消息列窄于 23rem 时 85%）；助手消息按自身宽度切换版式（容器查询，阈值 `--container-chat-message` = 23rem）：窄时头像与 `leading` 同一行、正文与操作区通栏在下，宽时为头像列 + 内容列；子元素（工具调用、正文）依次竖排；`streaming` 时正文末尾闪烁光标并 `aria-busy`，其余状态在正文下方显示徽标与说明，正文保留；操作区始终可见；长词与长链接换行 |
| `ThinkingIndicator`（`@saas/ui/chat`） | `label`、`showIcon?` | — | 等待首个输出时的三点 + 文字；不是实时区域（页面另有状态播报）；减少动态效果时三点静止 |
| `ThinkingSteps` / `ThinkingStepsHeader` / `ThinkingStepsContent` / `ThinkingStep`（`@saas/ui/chat`） | 根：`defaultOpen?`（默认折叠）/ `open?`；标题：`children`、`busy?`；步骤：`label?`、`children`、`status?` | `onOpenChange(open)` | radix-ui `Collapsible`，按钮带 `aria-expanded`；推理文本作为单步传入，原样换行 |
| `ToolCall`（`@saas/ui/chat`） | `name`、`state: 'pending' \| 'running' \| 'done' \| 'error'`、`labels`、`children?`（详情）、`defaultOpen?` / `open?` | `onOpenChange(open)` | 默认不显示参数与结果；有 `children` 时头部才是展开按钮；`running` 转圈在减少动态效果时静止 |
| `InputMessage`（`@saas/ui/chat`） | `value`、`placeholder`、`labels`、`busy?`、`disabled?`、`sendDisabled?`、`leading?`、`trailing?` | `onValueChange(value)`、`onSend(trimmed)`、`onStop?()` | Enter 发送、Shift+Enter 换行、输入法组字不发送；空内容、`disabled`、`sendDisabled` 与 `busy` 不发送；`busy` 时发送换成停止，焦点在按钮上时移到输入框；`textareaRef` 取输入框元素；内边距按输入区宽度（容器查询）；高度随内容增长，约 8 行后框内滚动；没有附件 |

接线现状：对话页（`features/ai/chat-page.tsx`）与嵌入式 `SubjectChat`（`features/ai/subject-chat.tsx`）共用 `ChatThread` / `ChatComposer`
（`@saas/ui/chat` 组件 + 适配层 `message-parts.tsx`）；**SubjectChat 使用 EmbeddedChat**（inline / panel，手机底部抽屉），对话状态按会话
保存在外壳之外（`chat-session.ts`）。二者经 `features/ai/chat-extras.tsx` 接入推荐追问、
消息评分（`setMessageFeedback`；点踩原因为画板的四个选项，取值 `FEEDBACK_REASONS` 与服务端校验、`ai_message_feedback.reason` 的约束一致，刷新后还原，后台 `/admin/feedback` 可按原因筛选；共享对话勾选项写入 `ai_message_feedback.share_conversation`，只有同意的反馈后台才能查看被评回复与之前最近 3 条消息）与余额不足弹窗（`INSUFFICIENT_CREDITS` 的数值，入口跳到账单页 `#credit-packs` /
`#subscriptions`，构建时套餐快照中明确没有订阅时不显示订阅入口；`CREDIT_DEBT` 等仍为账单链接）。`CreditEstimate`、`LockedFeature`、
`DailyClaimNotice` 暂只在 `/dev/ui` 展示，由后续页面（账单页 8.7、长文阅读器 8.4 等）按需接入。

### 6.2 多语言溢出

新页面与改动的页面在 390px 宽下按下表检查，页面不得出现横向滚动。

| 元素 | 默认行为 |
|---|---|
| 按钮（含带文字的图标按钮、表单提交按钮、工具条操作） | 文字不换行、不截断。容器为按钮让位，按钮组可换行排布，工具条可把溢出的操作收进菜单，手机上按钮可通栏。 |
| 表头、徽标、标签页、侧边栏条目、面包屑 | 单行截断加省略号。可用键盘聚焦的元素用 Tooltip 提供完整文字，不可聚焦的用 `title`。截断后仍要能区分相邻条目。标签页全部截断到无法区分时，让标签栏横向滚动。 |
| 标题（页面 h1–h3、卡片标题、对话框标题） | 允许换行，保留完整标题。长词与长链接用 `overflow-wrap: anywhere`。 |
| 正文、说明文字 | 正常换行。长词与长链接用 `overflow-wrap: anywhere`。 |
| 表单标签 | 标签可换行，为标签和输入框分别留出足够宽度。 |

**溢出验收语言**取项目已启用语言中界面短文案平均显示宽度最大的一种。对所有已启用语言共有的文案键，
去掉 `{占位符}` 和标签后，将默认语言中不超过 40 个字符的键计为短文案，主要覆盖按钮、标签与表头。
东亚宽字符与全角字符（Unicode East Asian Width 的 W、F）按 1em 计，其余字符按 0.55em 计（Inter 平均字宽的近似值）。
用显示宽度比较语言，并用各语言在短文案中最宽的键数作为辅证。

模板选定 `en`，也是模板的默认语言。2026-12-02 核对，`en` 与 `zh` 共有 1569 个文案键，其中短文案 1230 个。

| 语言 | 全部文案平均字符数 | 全部文案平均宽度 | 短文案平均宽度 | 短文案中最宽的键数 |
|---|---|---|---|---|
| en | 28.4 | 15.64em | 8.30em | 1148 |
| zh | 9.7 | 9.08em | 5.06em | 82 |

衍生项目把选定结果写入 `docs/design/visual-system.md`。启用语言变化时重新统计并更新选定结果。
设计画板与验收截图按 [§8.2](#82-设计稿确认与原型索引) 使用这一语言。

在项目根目录运行以下只读命令（需 Python 3）。参数依次为默认语言和其余已启用语言，关闭多语言时只传默认语言。
宽度并列的键计入排在最前的语言，平均宽度并列时也按同一顺序选定。

```sh
python3 - en zh <<'PY'
import json
from pathlib import Path
import re
import sys
from unicodedata import east_asian_width

def read_messages(locale):
    messages = {}
    for path in sorted((Path("apps/web/messages") / locale).glob("*.json")):
        for key, value in json.loads(path.read_text(encoding="utf-8")).items():
            if key != "$schema" and isinstance(value, str):
                messages[key] = re.sub(r"{[^{}]*}|</?\w[^<>]*>", "", value)
    return messages

def width(text):
    return sum(100 if east_asian_width(char) in ("W", "F") else 55 for char in text)

locales = sys.argv[1:]
messages = {locale: read_messages(locale) for locale in locales}
keys = set.intersection(*(set(entries) for entries in messages.values()))
short = [key for key in keys if len(messages[locales[0]][key]) <= 40]
if not short:
    raise SystemExit("没有共有短文案，请检查默认语言与启用语言参数")

widths = {locale: {key: width(messages[locale][key]) for key in keys} for locale in locales}
widest = {locale: 0 for locale in locales}
for key in short:
    widest[max(locales, key=lambda locale: widths[locale][key])] += 1

print(f"共有文案键 {len(keys)}，短文案键 {len(short)}")
print("语言 | 全部文案平均字符数 | 全部文案平均宽度 | 短文案平均宽度 | 短文案中最宽的键数")
short_totals = {}
for locale in locales:
    chars = sum(len(messages[locale][key]) for key in keys)
    total_width = sum(widths[locale].values())
    short_totals[locale] = sum(widths[locale][key] for key in short)
    print(f"{locale} | {chars / len(keys):.1f} | {total_width / len(keys) / 100:.2f}em"
          f" | {short_totals[locale] / len(short) / 100:.2f}em | {widest[locale]}")
print(f"溢出验收语言 {max(locales, key=short_totals.get)}")
PY
```

### 6.3 断点与内容宽度

设计稿 D4（设计师 2026-12-02 确认，原型索引「断点与内容宽度」一行，副本 `prototypes/spacing-layout/Breakpoints.dc.html`、
`Workbench768.dc.html`、`Reader768.dc.html`）。断点沿用 Tailwind 的四档，不新增；内容宽度只用 Tailwind 现有档位，不设命名 token。
以下几处在画板确认后经设计师评审修订，与副本 Breakpoints.dc.html 不同时以本文为准：栅格规则区分带侧边栏的页面与公开页；断点表补充营销页头、公开页页脚链接区、文档页侧栏三行，并改写 LinkCardGrid 与 lg 卡片栅格两行；768 宽画板只在页面自身内容换形态时才加。

**断点按视口计算，不按内容区计算**。视口 768 时侧边栏刚展开，工作台内容区只有 448
（768 − 侧边栏 248 − 外边距 8 − 内边距 32 × 2）。

- 带侧边栏的页面（工作台、后台）：栅格在 md 保持 2 列，3 列以上从 lg（1024）开始。
- 公开页没有侧边栏，768 时内容区约 704，3 列可以从 md 开始，4 列从 lg 开始。

**断点表**：「换形态」指结构变化（抽屉、折叠、列数、显示与隐藏），不含单纯的间距微调。

| 断点 | 前缀 | 换形态的组件与页面 | 行为 |
|---|---|---|---|
| sm ≥ 640 | `sm:` / `max-sm:` | `DailyClaimNotice` | 640 以下自动紧凑：去掉圆形图标底，按钮放不下时换行 |
| | | `DataTable` 详情字段 | 640 以上为「标签 12rem + 值」两列，以下上下堆叠 |
| | | 后台页面内边距 | `p-4` → `p-6` |
| | | 应用页卡片栅格 | 常见 1 列 → 2 列（`sm:grid-cols-2`） |
| | | 首页主标题 | 字号在此切换；字号阶梯补档后改由 hero 角色自己切换，页面不再写断点字号 |
| | | 营销页头 | 640 以下导航折成两行（`flex-wrap`）：站点名与右侧登录、开始按钮在第一行，导航在第二行；以上单行 |
| | | 公开页页脚链接区 | 640 以下站点简介与各组链接单列堆叠，以上 4 列（站点简介 + 产品、资源、法律三组链接） |
| md ≥ 768 | `md:` / `max-md:` | 工作台侧边栏 | 768 以下收为 300 宽的抽屉，顶部条出现菜单按钮；内容面板去掉 8px 外边距、圆角与阴影，铺满视口 |
| | | 工作台内容区 | 左右内边距 `px-4` → `px-8` |
| | | 文档页侧栏 | 768 以下单列，侧栏（搜索与导航）排在正文之前；以上为左侧 14rem 侧栏加正文两列 |
| | | 后台导航 | 768 以下在页面顶部横排换行；以上为左侧 240 宽的吸顶竖栏 |
| | | `EmbeddedChat` | 768 以下两种变体都变为悬浮按钮 + 模态底部抽屉 |
| | | 通知铃铛 | 768 以上为 384 宽的 `Popover`，以下为底部 `Sheet` |
| | | `Pagination` | 768 以下只显示上一页、当前页、下一页 |
| | | `Breadcrumb` | 768 以下隐藏当前项，最后一级上级可截断 |
| | | `LinkCardGrid`、`LinkList`、`SeriesNav` | 768 以下单列；768 起 `LinkCardGrid` 按 `columns` 为 2 或 3 列；`LinkList` 行高 44，「查看全部」移到列表之后 |
| | | `LanguagePrompt`、`LanguageMenu` | 提示条 768 以上在右下、宽 360，以下左右各留 12；菜单在手机上行高 44 |
| | | 公开页页脚 | 768 以下语言与主题移入页脚设置行，只留 Ask AI 悬浮 |
| | | `Reader` 顶栏与标题 | 768 以下顶栏按钮收为 36 的图标按钮；标题 768 以上用 `text-display` |
| | | 营销区块 | 上下内边距 64 → 96（§3.4） |
| lg ≥ 1024 | `lg:` / `max-lg:` | `Reader` 目录 | 1024 以上为左侧 13rem 的吸顶目录，以下为正文上方的折叠下拉 |
| | | `Reader` 容器 | 左右内边距 `px-4` → `px-8`，顶部留白加大 |
| | | 卡片栅格 | 带侧边栏的页面 2 列 → 3 或 4 列（`lg:grid-cols-3` / `4`）；公开页 3 列 → 4 列 |
| xl ≥ 1280 | `xl:` | 没有组件在此换形态 | 只用于少量栅格加列（`xl:grid-cols-4`）。侧边栏的抽屉断点可配置为 640 / 768 / 1024 / 1280，模板取 768 |
| 容器查询 ≥ 23rem（368px） | `@chat-message:` | `ChatMessage` | 按消息列自身宽度切换：窄于 23rem 时头像与推理按钮同一行、正文通栏，用户气泡最宽由 80% 放到 85%（§6.1） |
| | | `InputMessage` | 内边距按输入区自身宽度切换，不看视口 |

**内容最大宽度**：每种页面模式一个值。「说明」中标「现状 →」的条目与当前代码不同，代码对齐另行提交，新代码按本表写。

| 页面模式 | 类名 | 像素 | 说明 |
|---|---|---|---|
| 工作台 · 侧边栏布局 | `max-w-6xl` | 1152 | 内容区容器，与现状一致 |
| 工作台 · 顶部布局 | `max-w-4xl` | 896 | 现状保留 |
| 后台列表与详情 | `max-w-7xl` | 1280 | 现状 → 不设上限，改为加上限；只在视口宽于约 1570 时生效，避免超宽屏上表格行过长 |
| 单列表单 | `max-w-2xl` | 672 | 设置页、后台详情中的表单；现状 → 2xl 四处、xl 两处，统一为 2xl |
| 登录与注册卡片 | `max-w-sm` | 384 | 与现状一致 |
| 独立单任务表单页 | `max-w-lg` | 512 | 订阅、等候名单等，与现状一致 |
| 文章页 | `max-w-3xl` | 768 | 博客、指南、法律页，与现状一致 |
| 长文阅读器 | 组件自带 | 720 | `Reader` 正文 45rem，外层容器 66rem，目录列 13rem；属于模板组件，不改 |
| 内容集合列表页 | `max-w-5xl` | 1024 | 博客首页、指南首页，与现状一致 |
| 营销区块容器 | `max-w-6xl` | 1152 | 含页头与页脚，与现状一致 |
| 营销区块内的文字块 | `max-w-2xl` | 672 | 区块标题与副标题；首屏与常见问题为 `max-w-3xl`，现状保留 |
| 对话消息列 | `max-w-180` | 720 | 与现状一致；是 Tailwind 的数值档，不是任意值 |

**对设计稿与验收的要求**：

- 页面自己的内容里含上表 md 或 lg 一行的组件，或者页面有随断点变列数的栅格时，加一块 768 宽的正常态画板。
  只因外壳（工作台侧边栏、后台导航、公开页页头页脚）换形态的页面不用加，外壳在 768 的样子以 `Workbench768` 画板为准。
  768 是侧边栏刚展开、阅读器目录仍折叠、内容区最窄的宽度，最容易出挤压；示范见同一画布的 `Workbench768`、`Reader768` 画板。
- 容器写法固定为「居中 + 最大宽度 + 页面内边距」：`mx-auto w-full max-w-*` 加上 §3.4 的页面内边距；文字块在容器内再限一次宽度，
  不靠换行符控制行长。
- 不写断点字号与任意宽度：字号随断点的变化由字号角色自己承担；宽度只取上表的档位，确有新需求时先改本表。

### 6.4 页面状态

空、加载、错误三种状态用 `@saas/ui` 的 `EmptyState`、`Skeleton` / `SkeletonGroup`、`ErrorState`（用法见 §4「页面状态」），
不在页面里自写骨架或空态。设计稿 D5 见原型索引「页面状态组件」一行（`page-states/`），预览 `/dev/ui#page-states`。

| 状态 | 用什么 | 规则 |
|---|---|---|
| 空：首次使用 | `EmptyState` | 结构固定为图标、一句话、至多一个主操作。标题说明为什么空，说明写下一步做什么；操作是「新建…」等开始动作（整页为主要按钮，卡片与表格内为描边按钮） |
| 空：筛选后无结果 | `EmptyState` | 与首次使用分开写：标题说明没有符合条件的结果，说明建议放宽条件，唯一的操作是描边的「清除筛选」，不给「新建」 |
| 加载：首屏数据 | `SkeletonGroup` + `Skeleton` | 按最终布局摆放骨架（卡片内行距、表格行高与真实一致，表格保留真实表头与 5 行），不用整页转圈；手机上表格按卡片列表画 |
| 加载：操作中的等待 | 按钮忙碌态 | 用 `Button` 的 `loading` / `SubmitButton`，不另画骨架或遮罩 |
| 错误：整页或区块读取失败 | `ErrorState` | 标题说明什么没读到，说明给原因或下一步；能重试时传 `retry`，重试没有意义时（无权限、已删除）不传；交互后才出现的错误传 `announce` |
| 错误：表单提交 | `FieldErrors` 与 Toast | 不用 `ErrorState` |
| 错误：公开页面数据读取失败 | 降级 | 按现有规则降级显示，不显示错误块 |

三种状态都不加入场动画，出现与消失直接切换；骨架在减少动态效果时为静止底色。390px 宽下状态块不超出所在盒子，说明文字换行，按钮不换行不截断。

### 6.5 图表

`@saas/ui/charts`（admin-charts-console / split-multisite-stats，设计稿 [`admin-charts/`](design-system/prototypes/admin-charts/)、[`multisite-stats/`](design-system/prototypes/multisite-stats/)）：后台概况与总控台共用。
只依赖 React，不用 Tailwind 类名与第三方图表库，类名带 `sc-` 前缀，样式在 `@saas/ui/charts.css`，只用图表色与现有语义 token；
`src/charts/` 不导入目录外的模块（总控台按目录原样复制）。页面按路由引入样式：`import chartsCss from '@saas/ui/charts.css?url'`，
在路由 `head` 的 `links` 加 `{ rel: 'stylesheet', href: chartsCss }`，公开页不加载。文字全部由调用方传入（没有默认文案）。
`packages/ui/test/charts.guard.test.ts` 守住类名、导入、颜色字面量与动效；`src/charts/` 与 `src/components/` 一样受组件指纹清单约束。

| 组件 / 函数 | 主要属性 | 行为 |
|---|---|---|
| `KpiCard` | `label`、`labelAddon?`（算法说明的悬停提示）、`value`、`deltaLabel`、`delta`（`formatDelta` 结果或 null）、`noDelta`、`deltaUnit?`、`goodWhen?`、`spark?` | 涨跌按 `goodWhen`（默认上升为好）用 `--success-text` / `--destructive`，持平与无数据为次要色；走势线装饰性；涨跌数字与单位整体换行，不撑出卡片 |
| `KpiGrid` | `className`（列数等布局）、`children`（一排 `KpiCard`） | 每张卡片的变化文字与最短 48 的走势线都放得下时整组同行，有一张放不下就整组把走势线换到下一行靠右，同一排高低一致 |
| `StackedBarChart` / `DualLineChart` | `title`、`alt`、`emptyText`、`series[{ label }]`、`points[{ tick, title, values, partialNote? }]`、`formatValue`、`tooltip?`、`legendExtra?` | 纵轴 0 / 中 / `niceMax`；横轴最多 5 个刻度；第 1–4 个系列蓝、橙、青绿、梅紫，第 5 个起四色循环加斜纹；负数按 0 画、提示显示原值；非零柱段至少约 2px 高，堆叠缝隙不吞掉小值；双线图只有一个点时直接画点；悬停、触屏点按（抬手时按点按位置选点，在图上滑动页面不选点）或 Tab 聚焦（默认最近一点）后方向键 / Home / End 逐点显示提示（读屏播报），Esc 关闭；提示框放参考线旁、放不下时翻边或贴住坐标区一端，最宽为坐标区宽度，窗口缩放时按新宽度重新定位，不撑出页面；带 `partialNote` 的点（如不满 7 天的周）柱子画浅一档（系列色与卡片色各半，描边仍用系列色），折线连到它的一段画虚线，提示框日期下显示这句说明；无点或全为 0 时保留坐标框、居中显示 `emptyText`、不可聚焦 |
| `FunnelCard` | `title`、`steps[{ label, value, note? }]`、`formatValue`、`emptyText` | 横条按第一步的比例；名称与数字同一行，`note` 放不下时整体换到下一行靠右；第一步为 0 时显示空状态 |
| `RetentionTable` | `title`、`cohortHeader`、`sizeHeader`、`weekHeaders`、`rows[{ cohort, size, weeks }]`（比例 0–1，未过完为 null）、`formatRatio`、`formatSize`、`emptyText` | 每 9 个百分点一档取蓝阶（`retentionStep`），null 留空；窄屏横向滚动，可滚动且右边还有列时右缘渐隐 |
| `PendingStrip` | `label`、`items[{ id, label, count, href }]`、`unknownText`、`renderLink?`、`formatCount?` | 数量 > 0 以提醒色标出，null（读取失败）显示 `unknownText`（只表示读不到，0 照常显示 0）；同一排等高；`renderLink` 接路由的 Link |
| `RangeTabs` | `label`、`options`、`value`、`onChange` | 一组 `aria-pressed` 按钮；触屏 44px |
| `ChartCard` | `title`、`legend?`、`children` | 图表卡片外框，自定义卡片（如总控台对比表）复用 |
| `niceMax` / `bucketByWeek` / `formatDelta` | — | 纵轴上限（留 8% 后取 1、1.2、1.6、2、3、4、5、6、8 × 10ⁿ，无数据为 4）；按 ISO 周分桶（首尾不满一周照实际起止）；较上期变化（相对变化上期为 0 时 null，`mode: 'points'` 为百分点） |

`/dev/ui#charts` 用示例数据与新站空数据各渲染一套，含 7 / 30 / 90 天切换（90 天按周合并）。

### 6.6 用词：账户与账号

普通用户看到的文字里，数据、积分与计费归属的那个单位（代码里的 workspace / organization）只叫「账户」，
英文 account；不写「工作区」「工作空间」「空间」「workspace」。由 `pnpm check` 的
`scripts/check-account-wording.mjs` 守着，词义不同或只给管理员看的文字登记在 `check-account-wording.allow.json`。
博客与指南正文不在检查范围（这些词在文章里常有别的意思），由作者自己复核。
代码命名、文案键名、网址、事件名、后台与 admin MCP 的文字不变。

| 指什么 | 中文 | 英文 |
|---|---|---|
| 注册时自动开通、只属于本人的 | 个人账户 | Personal account |
| 可邀请成员共用的 | 团队账户 | Team account |
| 当前账户的设置页 `/app/$slug/settings` | 账户设置 | Account settings |
| 登录者本人那页 `/account` | 个人资料与安全 | Profile & security |
| 打开上一页的菜单（含退出登录） | 个人菜单 | Profile menu |
| 用来登录的身份 | 账号；删除时写「登录账号」 | account；容易混淆处写 user account |

- 同一个菜单、导航里不出现两个相同的入口名，由 `features/app-shell/entry-names.test.tsx` 守着。
- 删除、转让、移除成员、邀请、欠款一律写全称（「团队账户」或「登录账号」），不单写「账户」，并说清不受影响的是哪一个。

## 7. 组件预览页

`/dev/ui`（`apps/web/src/routes/dev/ui.tsx`，页面在 `features/ui-preview/`）按组件分节展示 `@saas/ui` 全部共享组件的
变体与状态，顶部可运行时切换预设、明暗、shape、density；示例数据为中性领域，文案在
`messages/<locale>/ui-preview.json`。路由的 `beforeLoad` 经 server function 在服务端读取非密钥变量 `UI_PREVIEW`，
只有 `true` 时开放：`wrangler.jsonc` 的顶层（开发）与 `env.staging` 设为 `true`，`env.production` 不设
（`scripts/production/check-wrangler-envs.mjs` 拦截）；自托管未传入该变量即关闭。该页不在预渲染范围与 sitemap 中，
并输出 `noindex`。新增组件或变体时同步在预览页补一节。

## 8. 设计关卡

### 8.1 何时需要设计稿

本节是判断标准的唯一来源；技能与 `AGENTS.md` 只引用这里。

| 需要已确认的画布稿 | 免设计稿 |
|---|---|
| 新增路由文件（app、admin、营销或独立静态页），包括套用现有页面模式的新页面 | 文案与翻译修改 |
| 增删或重排页面的顶层区块，改变导航方式或信息层级 | 表格加列；已有表单加字段 |
| 新增多步流程、抽屉或整屏弹窗 | 已有区块内换组件变体；间距、对齐、已有 token 之间的替换 |
| 新增页面模式 | 缺陷修复，仅限恢复已确认设计稿或现有页面应有的样子 |
| 建立或改变视觉方向（品牌 token、字体、多站点配色） | 在已有内容集合（博客、文档、法律页）中新增文章，不改版式 |

拿不准是否需要设计稿时，向设计师或使用者确认，不自行判定为免。谁确认设计稿见 §8.2，
设计流程见 `ui-design` 技能（`.agents/skills/ui-design/SKILL.md`）。

### 8.2 设计稿、确认与原型索引

三个名字各管一件事：`docs/design-system.md`（本文，模板设计规范）、`docs/design-system/`（模板自己的设计稿副本，
生成器不复制到衍生项目）、`docs/design/`（衍生项目自有的视觉规范、参考、原型副本与 forks 登记）。

- **出稿方式（两种交付方式）**：按下表与语言要求覆盖状态，状态矩阵要求的每一块都做成单独画板，各有一张 PNG。
  tweak 切换只用于矩阵之外的补充状态。两种方式在状态矩阵、确认分类与关卡检查上要求一致：
  1. **claude.ai Design Artifact**：用 claude.ai 的 Design Artifact 类型产出画布，提交画布链接供确认者查看，确认时导出画板源码与原尺寸 PNG。
  2. **本地样张**（承担设计师职责、但所在模型不能创建 Artifact 时）：每块画板一个可离线打开的 `<画板>.html`、同目录同名原尺寸 PNG（`<画板>.png`，用浏览器按画板尺寸截图代替 Artifact 导出），交付时把副本目录路径与 PNG 发给确认者查看。原型索引的「画布链接」列写「本地样张」。

  | 状态 | 画板 |
  |---|---|
  | 正常态 | 桌面 1440 与移动 390 各画浅色、深色，共 4 块。何时加 1 块 768 宽的浅色正常态见下文。 |
  | 空、加载、错误 | 移动浅色各 1 块，另补至少 1 块深色异常态。优先画深色错误态，检查危险色与淡底的对比度。 |
  | 套用现有页面模式的新页面 | 覆盖正常态与 1 个深色异常态。 |

  何时加 768 宽画板以 [§6.3 对设计稿与验收的要求](#63-断点与内容宽度) 为准：页面自己的内容含 §6.3 断点表 md 或 lg 一行的组件，
  或有随断点变列数的栅格时才加；只因外壳（工作台侧边栏、后台导航、公开页页头页脚）换形态的页面不用加。
  移动浅色正常态用 [§6.2 的溢出验收语言](#62-多语言溢出)。默认语言不同时，另画一块默认语言的移动画板。
  有 768 宽画板时，用 768×1024 浅色截图与之对照。验收时在溢出验收语言的路由前缀下至少截一张 390 宽的图。
  默认语言使用无前缀地址的站点沿用该地址。应用区沿用无前缀路由，通过账号语言与会话切换文案，见 [多语言 SEO 规范](multilingual-seo.md#ml-02-不按语言跳转)。
- **确认**（使用者 2026-12-02 决定）：「设计师」指项目中负责出设计稿与评审界面 PR 的常驻 agent。确认者按设计稿的内容分两类：
  - **使用者本人确认**：
    1. 新站（新衍生项目或多站点项目的新站点）的视觉方向，以及改变已有视觉方向（品牌 token、字体、多站点配色）；
    2. 首页的整体改版；
    3. 核心流程的整体改版。核心流程指：注册与登录（注册、登录、邮箱验证、找回密码）；生成（对话、Agent 对话、创作页等发起 AI 生成并查看结果的主界面）；
       付费墙（积分不足、套餐或模型权限不足时的提示与升级入口）；结账（定价页、套餐与积分包的购买、支付结果）。
       衍生项目可在 `docs/design/visual-system.md` 增列自己的核心流程，不能删减本清单。

    「整体改版」指重排页面骨架、步骤顺序，或同时改动该流程的多个页面；在这些页面内新增或调整单个区块、状态属于下一类。
    只接受使用者本人在会话中的明确确认，画布评论、沉默、只提意见、其他 agent（含设计师）的转述都不算。记录附使用者原话。
  - **设计师确认**：其余需要设计稿的新页面与布局改动（§8.1 左列）。设计师按本规范核对后确认：只用现有 token 与组件、
    状态矩阵完整、符合 §6 的页面模式。记录写明确认者是设计师、确认日期与依据（核对的规范条目，以及不属于上一类的理由）。
    设计稿附带的变更提议中，新增或修改 token 属于改变视觉方向，由使用者确认；只用现有 token 组合出的新组件可由设计师确认。
  - **拿不准属于哪一类**时，按需要使用者确认处理。项目没有设计师时，全部由使用者确认。
  - **出稿资格按职责区分**：承担设计师职责的 agent 即使所在模型不能创建 Artifact，也可用本地样张出稿；
    **不能出稿的 agent**（Codex、子代理、并行 worker 等不承担设计师职责的 agent）仍不自行出稿，也不替使用者或设计师确认。
    缺设计稿时把页面清单、用户角色与数据来源交给设计师（经协调者或项目约定的渠道）请其出稿，不必停下等使用者；项目没有设计师时停止并报告。
  - 确认后画布或本地样张再改动，须由原类别的确认者重新确认，并同步更新副本与索引。
- **副本**在确认时保存（本地样张在提审前即已落地在副本目录，确认后随索引一并提交）：
  - **Artifact 画布**：用 Artifact 工具 `action: read` 的 `paths` 取回画布 `project/` 下的各画板 `*.dc.html` 与
    `canvas.json`，原样存入以画布命名的子目录。设计师同时为每块画板保存原尺寸 PNG，与对应的 `<画板>.dc.html` 同目录、同名
    （`<画板>.png`），导出步骤见 `ui-design` 第 5 步。项目没有设计师时由出稿的协调者导出。
  - **本地样张**：承担设计师职责、但所在模型不能创建 Artifact 时，每块画板一个可离线打开的 `<画板>.html`，用浏览器按画板尺寸截图得到同目录同名 PNG（`<画板>.png`），原型索引的「画布链接」列写「本地样张」，交付时把副本目录路径与 PNG 发给确认者查看；状态矩阵、确认分类与关卡检查要求不变。
  - 源码保留布局、token、文案和状态分支，PNG 用于离线查看与截图对照。实现与验收以副本为准，画布链接失效时仍可继续。
  - 模板：`docs/design-system/prototypes/<画布>/<画板>.dc.html`（本地样张为 `<画板>.html`）
  - 衍生项目：`docs/design/prototypes/<画布>/<画板>.dc.html`（本地样张为 `<画板>.html`）
- **原型索引**：副本目录下的 `README.md`（模板 `docs/design-system/prototypes/README.md`，项目 `docs/design/prototypes/README.md`），
  每个页面一行；无 OpenSpec change 的小任务也登记。OpenSpec `design.md` 只引用索引行，不重复写链接与确认记录。

  | 页面 / 路由 | 画布链接 | 确认日期 | 确认者与依据 | 副本文件 | 所属 change |
  |---|---|---|---|---|---|

  「确认者与依据」的写法：使用者确认写 `使用者：「<原话>」`；设计师确认写 `设计师：<依据>`。
  2026-12-02 之前登记的行表头为「使用者确认原话」，均为使用者确认，改表头时在原话前补「使用者：」即可。

- **关卡检查**须找到本页面的索引行及其指向的各个 `.dc.html`（或本地样张的 `.html`），并逐块核对同目录的同名 PNG。
  `PNG.md` 的两个导出入口豁免**只适用于 Artifact 导出**：按 `ui-design` 第 5 步的两个入口都尝试后仍未取得 PNG 的画板，可在同目录 `PNG.md` 登记文件名、未导出状态和实际失败原因，
  如「`Mobile.png` 未导出。原型视图找不到 Export 按钮，画布视图的标题栏导出按钮在 390 宽时无法点击。」记录齐全即可继续确认与实现。
  本地样张由浏览器按画板尺寸截图，没有导出失败的豁免。
  2026-12-02 之前登记的行豁免 PNG，改到对应页面时按本规则处理。

### 8.3 参考来源

- 组件与默认视觉：Fluid Functionalism（Radix 版，MIT），缺口用 shadcn/ui 补齐；交互原语为 Radix。
- 营销动效：Magic UI、beUI 等只在具体区块有设计稿时按需接入，不批量引入。
- 项目视觉方向的参考（网站或截图）由使用者提供，记录在项目的 `docs/design/` 中（`visual-system.md`），
  不写进本文。没有参考时只使用现有 token，不引入规范外的颜色、字体或组件样式。

### 8.4 界面验收与手机验收

- **默认做法**（使用者 2026-12-02 决定）：需要在手机上验收的界面改动（设计稿含移动画板的页面、响应式布局与触控相关改动），
  由设计师在浏览器中模拟手机宽度（390×844，浅色与深色）验收，与副本逐画板对照，并截图留证。
  截图写入 `EVIDENCE_DIR`（未设置时用已忽略的 `test-results/evidence/`）并提交到私有证据库，PR 只引用。
  命令见 `ui-design` 技能第 6 步。项目没有设计师时，由实现者或协调者按同样方式截图。
- 真机验收只在使用者要抽查时做，不是 PR 合并、任务勾选或 OpenSpec change 归档的前置条件；`tasks.md` 不把真机验收列为前置任务。
- 模拟宽度覆盖不到的方面（系统字体、安全区、软键盘、触控手感）在交付中记为未在真机验证，不阻断合并。

## 9. 衍生项目

### 9.1 文件归属

| 模板拥有（同步时更新，项目不改） | 项目拥有（模板创建后不再修改，同步不冲突） |
|---|---|
| `packages/ui/src/components`、`lib`、`hooks` | `apps/web/src/styles/brand.css` |
| `packages/ui/src/styles/globals.css` 与 `presets/` | `packages/ui/src/project/`（经 `@saas/ui/project` 导出） |
| `packages/ui/package.json`（含 `./project` 导出声明） | `scripts/check-ui.allow.local.json`（含 `brandContrast` 对比度例外：范围、组合、原因与选填的 `floor`；文件类范围写仓库相对路径，如 `apps/web/src/styles/brand.css`） |
| `apps/web/src/styles/app.css`（已在最后导入 brand.css） | `docs/design/`（视觉规范、参考、原型副本与索引、forks 登记） |
| 根布局 `apps/web/src/routes/__root.tsx` 与 `apps/web/src/features/theme/root-document.tsx`（项目经站点/主题属性扩展点定制） | `apps/web/src/features/ai/subject-providers.ts` |
| `scripts/check-ui.mjs`、`scripts/check-brand-contrast.mjs`、`scripts/check-ui.allow.json`、`packages/ui/tools/` | `template.config.ts` 中 `ui` 段的取值 |
| 组件指纹清单 `packages/ui/components.lock.json` | |
| 预览页、技能、本文、`template.config.ts` 中 `ui` 段的结构 | |

- `packages/ui/src/project/index.ts` 是项目组件入口，模板只初始化一次（`export {}`），经 `@saas/ui/project` 导出；
  该目录同样受 `pnpm check:ui` 与 `pnpm check:deps` 约束。
- `packages/ui/components.lock.json` 记录模板组件文件（`src/components/` 与图表 `src/charts/`）的内容哈希。模板修改组件后运行 `pnpm ui:lock` 重新生成并提交；
  衍生项目（存在 `.template-base.json`）中 `pnpm check:ui` 对比哈希，不一致即失败并提示下文的定制顺序。
- 生成器在副本中创建空的 `scripts/check-ui.allow.local.json` 与 `docs/design/README.md`（说明本目录各文件的用途），
  并且不复制 `docs/design-system/prototypes/`。
- `apps/web/src/features/theme/html-attributes.ts`（项目自有，模板创建后不再修改）：返回加到 `<html>` 的额外属性（如 `data-site`），根布局在服务端首屏合并；`lang`、`data-preset` 由模板写，不可覆盖。
- `apps/web/src/features/ai/message-parts.project.tsx`（项目自有，模板创建后不再修改）：按工具名注册工具卡片的显示名与详情渲染；
  未注册的工具只显示通用标签与状态。对话外观的定制按 [§9.2](#92-定制顺序) 的顺序进行（token → ui 配置 → project 包装），不改模板组件。
- `apps/web/src/features/app-shell/nav.project.ts`（项目自有，模板创建后不再修改）：登记项目的工作台侧边栏条目，
  或按 id 覆盖 / 移除模板条目（见 [§6](#6-页面模式)）。

### 9.2 定制顺序

项目不得直接修改模板组件文件（`components.lock.json` 校验会失败）。需要不同外观或行为时按顺序尝试，
前一步能解决就不进入下一步：

1. **token**：在 `brand.css` 覆盖变量（浅色与 `.dark` 成对给出），改色后运行 `pnpm check:ui`。
   它按浏览器的层叠规则把 `brand.css` 与基线、当前预设合并，按全局与每个站点（`:root[data-site="…"]`）的浅色、深色逐一检查对比度
   （正文 ≥ 4.5:1，焦点环与控件 ≥ 3:1），不达标时列出范围、组合、两侧变量、比值（截断到两位小数）与阈值。
   - 支持的写法：`:root` 或 `html`，加上 `.dark`、`[data-site]`、`[data-site="x"]` 的组合；`:is()` / `:where()` 按参数展开
     （`:where()` 的优先级为 0）。规则可以写在 `@layer`、`@supports`、`@media screen` / `@media not print` 中
     （`@layer` 按 CSS 层的顺序参与层叠：未分层的规则优先，子层排在父层自身的声明之前）。
   - 作用于根元素、但无法归入范围的覆盖会让检查失败，例如 `:root[data-theme="dark"]`、`body`、`:is(:root, .card)`、
     `@media (prefers-color-scheme: dark)` 中的 `:root`（深色只用 `.dark`）。改写成支持的写法，或按报告登记例外。
   - `brand.css` 中同一仓库内相对路径的 `@import` 会被顺着读取（递归，最多 8 层），导入时的条件当作外层条件：
     `@import "./x.css" print` 整个按打印样式处理（只列入摘要），`layer(x)` 按层 x 参与层叠，其他媒体条件按上面的规则归类。
     报告与摘要写明规则来自哪个文件，被导入文件中的失败按该文件的路径（相对仓库根）登记例外。
     外部地址（`http(s):`、`//`、`data:`）、绝对路径、仓库之外（含经符号链接指向仓库之外）或读不到的文件、超过 1 MB 的文件、
     循环导入会让检查失败：把覆盖直接写进 `brand.css`，或按报告登记例外。
   - 局部作用域（如 `.bg-inverse`、`[data-surface]`、带后代选择器的规则）、`@media print` 与 `:lang()` 规则不检查，
     列在检查输出的摘要中，由人工核对。不带 `:root` 的类或属性选择器（如 `.theme-warm`、`[data-theme="dark"]`）
     覆盖了检查用到的颜色变量时，输出会给出警告：这类规则常被直接挂在 `html` 上做主题切换，应改写为支持的写法。
   - 修色优先。修色属于改变视觉方向（[§8.2](#82-设计稿确认与原型索引)），由使用者确认。
   - 暂不修色时，在 `scripts/check-ui.allow.local.json` 的 `brandContrast` 中按报告登记例外：`scope`（报告中的范围，
     `*` 表示所有范围；「无法解析」须写具体范围；文件类范围写仓库相对路径，如 `apps/web/src/styles/brand.css`，旧写法 `brand.css` 仍按同义处理）、`check`（报告中的组合名）、`reason`（原因），以及选填的 `floor`
     （登记时报告的比值）。登记了 `floor` 后，比值继续下降到 `floor` 以下仍会失败；检查通过时输出每条例外对应的当前比值。
     修色后不再需要的例外会让检查失败，须同时删除：

     ```json
     {
       "brandContrast": [
         { "scope": "site=east dark", "check": "焦点环 / 主按钮", "reason": "焦点环外移 2px，与按钮之间露出页面底色", "floor": 1.0 }
       ]
     }
     ```

   模板自身的 `check-ui.allow.json` 不登记对比度例外。
2. **ui 配置**：调整 `template.config.ts` 的 `ui.preset` / `shape` / `density`。
3. **project 包装**：在 `packages/ui/src/project/` 写组合或包装组件，经 `@saas/ui/project` 导出。
4. **复制到 project 并登记**：把模板组件复制到 `packages/ui/src/project/` 后修改，并在 `docs/design/forks.md`
   登记来源文件、复制时的模板版本与原因；同步模板后对照上游改动手动合并。复制的组件仍受 UI 规范检查，
   需保留上游的任意值或颜色字面量时，在 `scripts/check-ui.allow.local.json` 按文件登记规则与原因，只登记 forks.md 不够。

项目中写出的通用组件按惯例回流模板；模板发布后，项目同步并删除自己的副本。

### 9.3 多站点

一个项目服务多个站点时，在 `brand.css` 用 `:root[data-site="<站点>"]` 与 `:root[data-site="<站点>"].dark`
分别覆盖品牌变量。`data-site` 在项目自有的 `apps/web/src/features/theme/html-attributes.ts` 中按 host / locale / pathname
返回（只在服务端首屏计算，客户端导航不重算），不修改模板根布局；各站点的视觉规范写在项目的 `docs/design/visual-system.md`。
运行时 `locale` 总有值（缺省为默认语言），只能描述页面语言，不能推断站点：SSR 请求按 `host` 判断站点，
`locale` / `pathname` 只用于预渲染（构建请求的 host 固定）时按语言或路径划分的站点；分享卡片的站点解析规则相同
（[分享卡片 §6.1](share-cards.md#61-多站点)）。

### 9.4 同步模板

`template-sync` 涉及 `packages/ui` 或基线 token 时，合并前对 staging 的 `/dev/ui` 与项目关键页面截图对比；
`/dev/ui` 返回 404 时跳过并记未验收；本次变化的模板组件与 `docs/design/forks.md` 登记来源的交集逐个列入报告。
偏差在品牌层或项目组件中修正，不改模板组件。

**待替换清单只减不增**。`pnpm check:ui` 扫描 `apps/*/src`、`plugins/*/src`、`plugins/*/routes` 与
`packages/ui/src/project` 的 tsx。存量违例登记在例外清单的 `pendingReplacement`（按文件、规则、原值、数量），
模板仓库中它们不得超出冻结的存量基线 `scripts/check-ui.pending-baseline.json`。
**基线只减不增，放宽须使用者同意**：`scripts/check-ui.test.mjs` 中写死一份基线上限快照（文件、规则、原值、数量），
基线只能是它的子集且数量不超过它。收紧不用改测试；新增条目或增大数量（包括总数不变的换条目）须同时改快照，评审时可见。

| 命令 | 用在哪里 | 作用 |
|---|---|---|
| `node scripts/check-ui.mjs --prune-pending` | 模板仓库与衍生项目 | 按实际匹配数收紧或删除 `pendingReplacement` 登记，文件键按字典序写回；模板仓库同时收紧模板清单、项目清单与基线，衍生项目只改 `check-ui.allow.local.json` |
| `node scripts/check-ui.mjs --snapshot-baseline <规则...>` | 仅模板仓库，新规则合并时运行一次 | 把指定规则当前的全部存量（正式例外除外）写入基线，并补齐 `check-ui.allow.json` 的待替换登记；之后把新增条目写进测试中的上限快照 |
| `node scripts/check-ui.mjs --write-pending <规则...>` | 仅衍生项目（存在 `.template-base.json`），且只在同步引入新规则的那次 | 把指定规则当前未登记的违例写入 `check-ui.allow.local.json` 的 `pendingReplacement`，原因注明模板版本；模板仓库中拒绝执行 |

- 失效登记（登记数量多于实际匹配数，或文件已不存在）在模板仓库中报错并提示 `--prune-pending`；
  衍生项目中模板清单的失效登记只警告（项目可能改过模板页面），项目清单的失效登记照常报错。
- 分批替换存量的 PR 都改清单与基线；rebase 冲突时取 main 的版本，再运行一次 `--prune-pending`，不手工合并。
- 基线文件与 `check-ui.allow.json` 同属模板，随同步更新，衍生项目不改；衍生项目不做基线检查。
- `--write-pending` 只在同步引入新规则的那次提交中使用：按升级说明运行，`pnpm check:ui` 通过后随同步提交。
  它会登记该规则下项目当前的全部违例，因此命令只接受 `check-ui.mjs` 的 `RULE_SINCE` 中引入版本晚于 `.template-base.json`
  版本的规则（基准记录在同步验证通过后才更新）。之后项目新写的违例应直接修复，确需保留的按文件登记 `exceptions`。
- 模板仓库按只有模板才有、生成器不交付的文件识别（`scripts/template-release.mjs` 等），不看包名，fork 或改名后仍然适用。
  模板仓库中出现 `.template-base.json` 时 `check:ui` 报错，并仍按模板执行基线检查。
- `off-scale-spacing` 规则按 §3.4 的 13 个档位检查 `p*`、`m*`、`gap*`、`space-x/y-*` 的数值档（含方向变体、负值与变体前缀，任意值归 `arbitrary-class`），报错时列出允许的档位与相邻档；`RULE_SINCE` 登记为 0.12.0，衍生项目在同步到该版本时运行 `--write-pending off-scale-spacing` 登记存量。
- `arbitrary-class` 把 Tailwind v4 的变量简写 `-(…)` 也当作任意值（末尾带 `!` 重要性标记的写法同样检查）。只有括号里恰好是一个变量名，且它在 `packages/ui/src/styles/globals.css` 或 `apps/web/src/styles/brand.css` 的**根范围**中声明过时放行，如 `z-(--z-sticky)`、`focus-visible:outline-(--focus-ring)`。根范围与 brand.css 对比度检查认的范围一致：`:root`、`.dark`、`:root[data-site]` 及其深色，且屏幕上总是生效；局部选择器、`@media` 等条件中声明的变量不放行。带默认值、运算、函数或多个值的一律报错，读不到基线样式文件时全部报错。间距类（`p*`、`m*`、`gap*`、`space-x/y-*`）与字号、行高变量（`text-(--fs-*)`、`text-(--lh-*)`、`leading-(--lh-*)` 等）用变量简写一律报错，即使变量已声明：间距只走 §3.4 的档位，字号只用 §3.2 的字号角色类（如 `text-heading`）。**有意的边界**：衍生项目在 brand.css 根范围中新声明的变量用于非间距、非字号类时会被放行，这不是漏洞；brand.css 归项目所有，新增变量按 §9.2 的定制顺序评审。

## 10. 常用命令

```sh
pnpm check:ui
pnpm check:deps
pnpm --filter @saas/ui typecheck
pnpm --filter @saas/ui test
```
