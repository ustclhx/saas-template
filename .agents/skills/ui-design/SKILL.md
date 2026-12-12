---
name: ui-design
description: 新增页面、较大布局改动或建立项目视觉方向前，基于设计规范用 claude.ai Design Artifact 或本地样张产出设计稿，经确认（视觉方向、首页与核心流程整体改版由使用者本人，其余由设计师）后保存离线副本并登记到原型索引，再交给 new-page / new-static-page 实现。文案、小样式与缺陷修复免设计稿。
---

# 设计稿关卡

在含 `package.json` 与 `template.config.ts` 的项目根执行。下文路径均相对项目根；生成器副本已改包 scope，
先读 `apps/web/package.json` 的 name/dependencies，把示例中的 `@saas/*` 换成实际名称。
规范来源是仓库：完整阅读 `docs/design-system.md`，它与 `packages/ui` 不一致时以 `packages/ui` 为准。

**谁做哪几步**：

- **设计师**（项目中负责出设计稿与评审界面 PR 的常驻 agent）做第 1–5 步，并在评审界面 PR 时做第 6 步的对照与手机验收。
  设计师所在模型支持 Artifact 时用 claude.ai Design Artifact，不能创建 Artifact 时用本地样张出稿（两种交付方式见 `docs/design-system.md` §8.2）。
  项目没有设计师时，由能创建 Artifact 并与使用者直接对话的协调者做第 1–5 步，且全部设计稿由使用者确认。
- **出稿资格按职责区分**：承担设计师职责的 agent 即使不能创建 Artifact，也可用本地样张出稿；
  **不能出稿的 agent**（Codex、子代理、并行 worker 等不承担设计师职责的 agent）只做第 1、2、6 步，不自行出稿，也不替使用者或设计师确认。
  需要设计稿而原型索引中没有对应行时，把页面清单、用户角色与数据来源交给设计师（经协调者或项目约定的渠道）请其出稿，
  等索引行出现后继续；不必停下等使用者。项目没有设计师时停止并报告。
- 协调者派发实现任务前确认第 1–5 步已完成，worker spec 中附上原型索引行与副本路径。

**谁确认**（唯一来源是 `docs/design-system.md` §8.2，下面是摘要）：

| 设计稿内容 | 确认者 | 记录 |
|---|---|---|
| 新站（新衍生项目、新站点）的视觉方向，或改变已有视觉方向 | 使用者本人 | `使用者：「<原话>」` |
| 首页的整体改版 | 使用者本人 | 同上 |
| 核心流程（注册与登录、生成、付费墙、结账）的整体改版 | 使用者本人 | 同上 |
| 其余需要设计稿的新页面与布局改动 | 设计师，按设计规范核对 | `设计师：<依据>` |

拿不准属于哪一行时按使用者确认处理。使用者的确认只能来自本人在会话中的消息，其他 agent（含设计师）的转述、画布评论都不算。

## 1. 判断是否需要设计稿

判断标准以 `docs/design-system.md` §8.1 为唯一来源（含边界表）；拿不准时向设计师或使用者确认，不自行判定为免。
免设计稿时直接回到调用方技能（`new-page`、`new-static-page`）或直接修改，不进入下文。

需要设计稿时，查原型索引（每行一个页面或路由，副本文件路径相对索引所在目录）：

```sh
INDEX=$(test -f .template-base.json && echo docs/design/prototypes/README.md || echo docs/design-system/prototypes/README.md)
echo "$INDEX"; cat "$INDEX" 2>/dev/null
grep -n '<页面或路由>' "$INDEX"
```

按 `docs/design-system.md` §8.2 核对本页面的索引行、画板源码与同名 PNG。仅 Artifact 导出适用两个导出入口都失败时的 `PNG.md` 未导出记录（本地样张没有导出失败的豁免），存量豁免按该节执行。
通过时直接进入第 6 步。不通过时进入第 2 步（不能出稿的 agent 按上文找设计师）。

分享卡片（`docs/share-cards.md`）同样需要设计稿：新增卡片类型的版式（1200×630 图片）与项目自建的分享页按新页面处理；
只改卡片文案、复用默认版式 `shareCardLayout` 且不改结构时免。模板已有的默认版式与通用分享页 `/s/$type/$token`
已登记在模板原型索引的「分享卡片版式」「通用分享页」两行。

完成标准：写明本次是「需要」还是「免」及依据的 §8.1 条目；需要时记录页面清单、用户角色、数据来源、所属 change（可空），
以及按 §8.2 应由谁确认（使用者或设计师）与理由。

## 2. 读取规范并确定视觉来源

```sh
test -f .template-base.json && echo 衍生项目 || echo 模板仓库
grep -nE '^export' packages/ui/src/index.ts
grep -nE '^export' packages/ui/src/project/index.ts
grep -nE -- '^ *--[a-z0-9-]+:' apps/web/src/styles/brand.css
ls docs/design 2>/dev/null
grep -n 'ui:' template.config.ts
```

- **模板仓库**：基线刻意保持中性（Fluid 默认视觉 + `ui.preset`），**不向使用者索取视觉参考**，设计稿只用现有 token 与组件。
  规范只读仓库（`docs/design-system.md` §1）；Design System 镜像是按账号私有的可选缓存，打不开时不申请共享，
  需要对照时在当前账号按仓库重建（见该节），落后时以仓库 token 为准。
- **衍生项目，已有视觉方向**（`docs/design/visual-system.md` 存在、`brand.css` 有覆盖）：以它与 `brand.css` 为准（项目镜像同为可选缓存），
  不索取参考。
- **衍生项目，尚无视觉方向，或本次要改变方向**：先执行第 3 步。

完成标准：列出本次可用的组件、token 来源（基线 / 预设 / 品牌）与视觉方向文件；缺少的组件记为待补，不在页面里临时写。

## 3. 衍生项目建立视觉方向（仅需要时）

视觉方向始终由使用者本人确认，设计师不代为确认。

1. **索取参考**：请使用者提供 1–3 个参考网站或截图，并说明想借鉴的方面（配色、字体气质、密度、圆角、插画）。
   没有参考时停止本步，继续用模板基线，不自行发明配色。
2. **提出方向**：在模板基线上只改品牌层可覆盖的变量（`--primary`、`--fluid-accent`、`--focus-ring`、`--radius`、表面与文字色等），
   用 claude.ai 的 Design System Artifact 发布项目镜像（Claude Code 中 Artifact 工具 `action: quickstart`、`intent: other`，
   按返回结果从 Design System 类型创建；承担设计师职责且所在模型不能创建 Artifact 时，改用本地样张展示并按画板尺寸截图发给使用者确认），内容包括浅 / 深色板、字号阶梯、按钮 / 输入 / 卡片样例。
3. **多站点**：一个项目多个站点时，每个站点给出一组覆盖，写成 `:root[data-site="<站点>"]` 与
   `:root[data-site="<站点>"].dark`。`data-site` 由项目自有的 `apps/web/src/features/theme/html-attributes.ts` 返回，不修改模板根布局。
4. **对比度**：正文与背景 ≥ 4.5:1；焦点环与背景、与主按钮 ≥ 3:1；浅色与深色都要满足。
5. **使用者确认后写入项目自有文件**：
   - `apps/web/src/styles/brand.css`：只写变量，浅色与 `.dark` 成对，`.dark` 规则在 `:root` 之后；
   - `docs/design/visual-system.md`（目录用途见生成器创建的 `docs/design/README.md`）：参考来源（链接或截图文件）、借鉴点、变量取值、多站点表（镜像链接不写入，镜像只是个人缓存）；
   - 参考截图放 `docs/design/references/`。
   不修改 `packages/ui/src/styles/` 与 `packages/ui/src/components/`（模板拥有）。

完成标准：使用者确认视觉方向并记录原话；`pnpm check:ui` 通过；brand.css 与视觉规范文档已提交到项目分支。

## 4. 产出设计稿

按 `docs/design-system.md` §8.2 选用以下两种交付方式之一，状态矩阵、确认分类与关卡检查要求相同：

- **claude.ai Design Artifact**：用 claude.ai 的 **Design** Artifact 类型产出画布（Claude Code 中 Artifact 工具 `action: quickstart`、`intent: design`，
  按返回的类型说明创建）。
- **本地样张**（承担设计师职责、但所在模型不能创建 Artifact 时）：在副本子目录内为每块画板编写一个可离线打开的独立 `<画板>.html`
  （固定主题、宽度与语言，仅引用同目录静态样式表，不依赖在线运行时），并用浏览器按画板尺寸截取同目录同名原尺寸 PNG（`<画板>.png`）代替 Artifact 导出。

- **状态矩阵**按 `docs/design-system.md` §8.2 执行。正常态做桌面（1440）与移动（390）的浅色、深色各 1 块。
  页面自己的内容含按断点换形态的组件或随断点变列数的栅格时，再画 1 块 768 宽的浅色正常态；
  只因外壳（工作台侧边栏、后台导航、公开页页头页脚）换形态的页面不用画（`docs/design-system.md` §6.3）。空、加载、错误各画 1 块移动浅色，另外至少补 1 块深色异常态，
  优先错误态。套用现有页面模式的新页面可只画正常态与 1 块深色异常态。
  状态矩阵要求的每一块都做成单独画板，各有一张 PNG。tweak 切换只用于矩阵之外的补充状态。
  不适用的状态（如纯静态页没有加载态）在画布或样张说明中写明原因。
- **溢出验收语言**用在移动浅色正常态。模板取 `en`，衍生项目读 `docs/design/visual-system.md`，未选定时按
  `docs/design-system.md` §6.2 统计。默认语言不同时，另画一块默认语言的移动画板。
- **只用规范内的元素**：颜色、圆角、字号、阴影取第 2 步确定的 token；组件取 `@saas/ui` 与 `@saas/ui/project` 已有组件。
- **规范外需求**：需要新颜色、新字号或新组件时，在画布旁或样张说明中单列「token / 组件变更提议」，等待确认：
  新增或修改 token 由使用者确认，只用现有 token 组合出的新组件可由设计师确认；
  模板 token 变更进模板基线，项目 token 变更进 `brand.css`，都不写死在页面里。
- **示例数据**：用中性领域的示例数据，不放真实用户信息与密钥。
- **分享卡片版式**：画布按 1200×630 出图，至少包括中文标题、英文标题、超长标题（截断加省略号）各一张，浅色为准；
  只用 `ShareCardTheme` 提供的颜色、圆角与字号（与 `packages/ui/src/share-card-theme.ts` 对应），布局限于 flex，
  不用远程图片、图表与 emoji；含中文的标题只有常规体（400），层级靠字号区分。项目品牌色写入
  `share-cards.theme.ts` 并与 `brand.css` 对应。验收用 `/dev/ui` 或卡片地址的 PNG 与副本对照，而不是第 6 步的页面截图。

完成标准：Artifact 方式的画布链接可打开，或本地样张的 `<画板>.html` 与同目录同名原尺寸 PNG 齐备；矩阵完整，变更提议单列。

## 5. 确认并登记

先按上文「谁确认」定出确认者：

- **使用者确认**：Artifact 方式把画布链接发给使用者；本地样张方式把副本目录路径与各画板 PNG 发给使用者查看；请其查看后在会话中答复；按意见修改后再次请求确认。只有使用者本人在会话中明确表示确认才算通过，
  画布评论、沉默、只提意见都不算。
- **设计师确认**：设计师按 `docs/design-system.md` 逐项核对——颜色、圆角、字号、阴影只用现有 token；组件只用 `@saas/ui` 与 `@saas/ui/project` 已有组件；
  状态矩阵完整；符合 §6 的页面模式；不属于须使用者确认的三类。全部满足才确认，并写下依据。有一项拿不准就改请使用者确认。
  只有设计师自己可以作出这一确认，其他 agent 不能替它登记。

确认后画布或本地样张再改动，须由原类别的确认者重新确认，并同步更新副本与索引。

1. **保存副本**：源码保留布局、token、文案和状态分支，PNG 用于离线查看与截图对照；按所选交付方式分别保存：

   - **方式 A（claude.ai Design Artifact）**：先用 Artifact 工具 `action: list`、`scope: "files"` 列出画布文件，再用 `action: read` 的 `paths`
     一次取回 `project/` 下的全部 `*.dc.html` 与 `project/canvas.json`，原样复制到副本目录下以画布命名的子目录，
     每个页面的索引行指向对应画板文件。设计师在确认时为每块画板保存原尺寸 PNG（项目没有设计师时由出稿的协调者导出），按以下步骤导出：

     1. 在 Agent Space 里登录画布所属的 claude.ai 账号。用 Ego Lite 打开单块画板的原型视图 `<画布链接>#play-<画板名>`。
        画板名取文件名去掉 `.dc.html`，如 `Mobile.dc.html` 用 `#play-Mobile`。宽窄画板都先尝试此入口。
     2. 点击右上角的 `Export`（`button[aria-label="Export"]`），先监听 download 事件，再选 `PNG 1×`。
        同一画布的首次授权弹窗「允许此 Artifact 下载文件？」可能在选择 `PNG 1×` 后晚几秒出现。等弹窗出现后，用真实鼠标坐标点击「保存文件」。
        后续导出无需重复授权。
     3. 原型视图找不到 `Export` 按钮或导出失败时，回到画布视图 `<画布链接>`，点击该画板标题栏的
        `button[aria-label="Export artboard <画板标题>"]`，同样监听下载并选 `PNG 1×`，首次授权按上一步处理。
        下载文件名为 `<画板标题>@1x.png`，另存为 `<画板>.png`。实测 390 宽的窄画板无法点击此按钮。
     4. 将下载保存到画板源码同目录，文件名为 `<画板>.png`，核对像素尺寸与 `<画板>.dc.html` 对应的画板一致。
        导出只包含画板默认状态。矩阵中的状态各用独立画板，tweak 切换留给矩阵之外的补充状态。
     5. 仅 Artifact 导出适用：两个入口都尝试后仍失败时，按 `docs/design-system.md` §8.2 在同目录的 `PNG.md` 登记该画板「未导出」和失败原因，确认和交接可继续。
        存量副本的 PNG 豁免也按该节执行。

   - **方式 B（本地样张）**：
     1. 将全部可离线打开的独立画板 `<画板>.html` 与共用静态资源（如 `styles.css`）保存到副本目录下以画布命名的子目录，每块画板固定单一主题、宽度与语言。
     2. 用浏览器（Ego Lite 或 Playwright）离线打开每块 `<画板>.html`，按登记视口宽度（桌面 1440 / 1280、平板 768、手机 390）与内容整高核对零横向溢出，以原尺寸（1×）截取同名 `<画板>.png` 存放在同目录，核对像素尺寸与画板一致。
     3. 本地样张由浏览器直接截图，没有导出失败的 `PNG.md` 豁免；每块 `<画板>.html` 都必须有对应的同目录同名 `<画板>.png`。交付给确认者时同时提供副本目录路径与 PNG 供查看。

   - 衍生项目：`docs/design/prototypes/<画布>/<画板>.dc.html`（本地样张为 `<画板>.html`）
   - 模板仓库：`docs/design-system/prototypes/<画布>/<画板>.dc.html`（本地样张为 `<画板>.html`）
2. **登记原型索引**（衍生项目 `docs/design/prototypes/README.md`，模板 `docs/design-system/prototypes/README.md`；
   不存在时按下表创建），每个页面一行，无 OpenSpec change 的小任务也登记（本地样张的「画布链接」列写「本地样张」，「副本文件」列逐块列出对应 `.html`）：

```md
| 页面 / 路由 | 画布链接 | 确认日期 | 确认者与依据 | 副本文件 | 所属 change |
|---|---|---|---|---|---|
| /app/$slug/reports | <画布链接> | YYYY-MM-DD | 设计师：套用列表页模式（§6），只用现有 token 与组件，非核心流程 | reports/Main.dc.html | add-reports |
| /（首页整体改版） | <画布链接> | YYYY-MM-DD | 使用者：「<原话>」 | home/Main.dc.html | redesign-home |
```

   已有索引的表头是「使用者确认原话」时改为「确认者与依据」，旧行均为使用者确认，在原话前补「使用者：」。

3. **OpenSpec**：有所属 change 时，在其 `design.md` 引用索引行（索引路径与页面名），不重复写链接与确认记录；
   已确认的 token / 组件变更提议写入该 design.md。

完成标准：索引行、画板源码以及每块画板的 PNG（Artifact 导出方式下可含 §8.2 允许的 `PNG.md` 未导出记录）已提交。后续实现与验收以副本为准，链接失效不影响开发。

## 6. 实现交接

回到调用方技能（`new-page`、`new-static-page`、`new-module`）实现，约束如下：

- 只从 `@saas/ui` 与 `@saas/ui/project` 导入组件；不直接导入 `radix-ui`、`motion`、`lucide-react`。
- 缺组件先补组件：模板仓库在 `packages/ui/src/components` 按 `packages/ui/UPSTREAM.md` 接入；
  衍生项目在 `packages/ui/src/project/` 新增并从 `packages/ui/src/project/index.ts` 导出，页面经 `@saas/ui/project` 使用。项目需要修改模板组件时，
  按 `docs/design-system.md` §9.2 的顺序处理（token → ui 配置 → project 包装 → 复制到 project 并在 forks 登记）。
- 不写死颜色、任意值尺寸、原生 `<select>`、`confirm()` / `alert()`；组件默认英文文案由应用层传入 `m.*()`。
- 设计稿中的各状态都要实现；在 390px 宽无横向滚动，浅色与深色与副本一致。

验收时用实际路由替换 `<页面地址>`。
`<溢出验收语言的页面地址>` 填该语言的实际地址。公开页用该语言的路由前缀（例如 `/es/pricing`），默认语言走无前缀地址的站点沿用该地址。
应用区使用无前缀地址与已切换到该语言的会话，截图命令用 `--load-storage` 加载会话。
`EVIDENCE_DIR` 未设置时用已忽略的 `test-results/evidence/`。

```sh
WEB_PACKAGE=$(node -p "JSON.parse(require('fs').readFileSync('apps/web/package.json','utf8')).name")
pnpm check
pnpm check:deps
pnpm typecheck
OUT=${EVIDENCE_DIR:-$PWD/test-results/evidence}/ui-design && mkdir -p "$OUT" && OUT=$(cd "$OUT" && pwd)
pnpm --filter "$WEB_PACKAGE" exec playwright screenshot --viewport-size=390,844 --full-page "<页面地址>" "$OUT/mobile-light.png"
pnpm --filter "$WEB_PACKAGE" exec playwright screenshot --viewport-size=390,844 --full-page --color-scheme=dark "<页面地址>" "$OUT/mobile-dark.png"
pnpm --filter "$WEB_PACKAGE" exec playwright screenshot --viewport-size=1440,900 --full-page "<页面地址>" "$OUT/desktop-light.png"
pnpm --filter "$WEB_PACKAGE" exec playwright screenshot --viewport-size=1440,900 --full-page --color-scheme=dark "<页面地址>" "$OUT/desktop-dark.png"
# 仅当副本里有 768 宽画板时执行
pnpm --filter "$WEB_PACKAGE" exec playwright screenshot --viewport-size=768,1024 --full-page --color-scheme=light "<页面地址>" "$OUT/tablet-light.png"
pnpm --filter "$WEB_PACKAGE" exec playwright screenshot --viewport-size=390,844 --full-page --color-scheme=light "<溢出验收语言的页面地址>" "$OUT/mobile-overflow-locale.png"
```

截图与副本逐画板对照，用对应的状态数据或夹具复现空、加载与错误画板。按 §6.2 核对溢出验收语言的截图。
差异逐项修正或记录为该设计稿的确认者确认过的偏离。需要登录的页面用 e2e 夹具或
`--load-storage` 加载会话；缺少条件时在交付中记为未验收。

**手机验收**（`docs/design-system.md` §8.4）：需要在手机上验收的界面改动，默认由设计师在评审 PR 时用浏览器模拟手机宽度
（上面的 390×844 截图，浅色与深色）验收，截图写入 `EVIDENCE_DIR` 留证，PR 只引用。项目没有设计师时由实现者或协调者按同样方式截图。
真机验收只在使用者要抽查时做，不作为合并、勾选任务或归档 change 的前置条件；模拟覆盖不到的方面（系统字体、安全区、软键盘）
在交付中记为未在真机验证。

## 常见故障

| 现象 | 处理 |
|---|---|
| 无法创建或打开 Design Artifact | 承担设计师职责但所在模型不支持 Artifact 时，改用本地样张完成第 3–5 步；不承担设计师职责的 agent 找设计师完成第 3–5 步（没有设计师时停止并报告，由协调者完成）；链接失效或属于其他账号时读取仓库副本继续，不申请共享 |
| 原型索引没有本页面 | 需要设计稿：回到第 2 步；不能出稿的 agent 找设计师出稿，没有设计师时停止并报告 |
| 副本缺 PNG | 按 §8.2 核对存量豁免与 Artifact 导出的 `PNG.md` 未导出记录（本地样张没有导出失败的豁免）。需要补齐时，Artifact 按第 5 步两个入口逐块导出（都失败时登记画板与失败原因后交接），本地样张用浏览器按画板尺寸补截同名 PNG。 |
| 设计稿需要规范外颜色或字体 | 回到第 4 步单列变更提议，使用者确认后改 token，不在页面写死 |
| `pnpm check:ui` 报颜色字面量或任意值 | 改用 token 工具类；确需例外（插画、第三方品牌图标）时在项目的 `scripts/check-ui.allow.local.json` 逐文件登记原因 |
| `pnpm check:deps` 报页面导入了 `radix-ui` / `motion` | 把交互封装进 `packages/ui`（模板）或 `packages/ui/src/project/`（项目）后经导出入口使用 |
| 深色下文字看不清 | brand.css 只覆盖了 `:root`；在 `.dark` 中补齐对应变量并重新核对对比度 |
| 模板组件指纹校验失败 | 衍生项目：改了模板组件，还原后按 `docs/design-system.md` §9.2 的定制顺序处理；模板仓库：改组件后运行 `pnpm ui:lock` 并提交 `packages/ui/components.lock.json` |
| 截图全白或停在登录页 | 页面需要会话或数据；用 e2e 夹具登录、本地数据库种子数据后重截 |

交付：判断结论、视觉方向文件（如有）、画布链接或本地样张副本目录与 PNG、副本与索引行、变更提议与确认记录（确认者、日期、原话或依据）、截图对照结果、未验收项。
维护本技能时复制 `.agents/skills/ui-design/SKILL.md` 到 `.claude/skills/ui-design/SKILL.md`，用 `cmp` 保证字节一致。
