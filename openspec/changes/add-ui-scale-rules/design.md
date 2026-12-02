## Context

- 字号 token 在 `packages/ui/src/styles/globals.css` 的 `:root` 中定义，共六个角色，每个角色都有 default 与 compact 值：
  display 28/34、title 16/22、subtitle 14/20、body 14/20、caption 12/16、micro 11/14。
  `@theme inline` 把它们映射为 `text-<角色>`；`lib/utils.ts` 把六个类名登记进 tailwind-merge 的字号组，否则 `cn()` 会丢掉字号。
- `scripts/check-ui.mjs` 用 TS 原生解析器扫描 tsx，规则有 `color-literal`、`arbitrary-class`、`native-select`、`browser-dialog`。
  例外清单分两类：`exceptions`（正式例外）与 `pendingReplacement`（存量，按文件、规则、原值与数量登记）。
  数量只作为上限，用不完不报错，因此失效的登记会一直留着。
- 衍生项目自有的 `check-ui.allow.local.json` 与模板清单格式相同。衍生项目可能修改了模板拥有的页面文件，
  所以模板清单中的条目在衍生项目里不一定还能匹配。

### 四个 change 的拆分（本次 7 项的总体安排）

| change | 任务书条目 | 依赖设计稿 | 何时可以开始 |
|---|---|---|---|
| `update-ui-design-gate-coverage` | 4 状态矩阵、5 溢出规则、6 原型 PNG（B 组） | 否 | 现在 |
| `add-brand-contrast-check` | 7 brand.css 对比度 | 否 | 现在 |
| `add-ui-scale-rules`（本 change） | 1 字号阶梯与检查、2 间距断点宽度 | 是（3 份） | 第 1 组现在；其余等设计稿 |
| `add-ui-state-components` | 3 空、加载、错误组件 | 是（1 份） | 设计稿确认后 |

拆分原则：每个 change 能单独合并、发布和归档，彼此不改同一个文件的同一段落。

- **1、2 项合在本 change**：二者共用同一套 `pendingReplacement` 机制，扫描规则都改 `check-ui.mjs`，
  存量替换的是同一批文件（每批同时处理字号与间距，每个文件只动一次）。
  衍生项目也只需在一次同步中登记一次存量。拆成两个 change 会让 `check-ui.mjs` 与 `check-ui.allow.json` 在两个分支上同时改动。
- **7 项单列**：不需要设计稿，也不改 `check-ui.mjs`，可以立即并行。
- **3 项单列**：只改 `packages/ui` 与预览页，设计稿由设计师确认即可，不必等使用者确认字号。
- **B 组合为一个 change、一个 PR**：三项都改 §8.2 与 `ui-design` 技能的相邻段落，拆开反而冲突。

`docs/design-system.md` 的章节号预先分配，避免冲突：

| 章节 | 归属 |
|---|---|
| §6.2 多语言溢出、§8.2 | B 组 |
| §3.2、§3.4 间距阶梯（新）、§6.3 断点与内容宽度（新）、§9.4 | 本 change |
| §4 新组件小节、§6.4 页面状态（新） | `add-ui-state-components` |
| §3.3、§9.1、§9.2 | `add-brand-contrast-check` |

## Goals / Non-Goals

**Goals:**

- 字号与间距都有成文的阶梯，`check:ui` 拦住新写的原生字号与档位外间距。
- 存量清单可证明只减不增；分批替换时 PR 之间不必手工解冲突。
- 衍生项目同步时不会因新规则而无法合并。

**Non-Goals:**

- 不检查「区块之间该用几档」这类语境规则。语境标准写进 §3.4，由设计稿与界面评审把关。
- 不改模板组件 `packages/ui/src/components` 内部的字号与间距（组件跟随上游 Fluid，由指纹清单管理）。
- 不检查 `max-w-*` 与断点前缀的用法，只成文。
- 不拆分设计规范文档，不定义界面评审标准（任务书「不在本次范围」）。

## Decisions

### 1. 新增字号角色（数值以设计稿为准）

- 任务书建议：heading 两档 20px / 24px 与 hero 一档 36–48px，含 compact 值与行高。
  hero 在手机与桌面可以取不同值，由 `globals.css` 中的媒体查询切换，不在页面上写断点字号。
- 名称由设计稿给出，须避开衍生项目已经占用的名称：xuanxue-saas 定义了 `--text-lead`（`text-lead`）与 `--font-heading`（`font-heading`）。
  `text-heading` 与 `font-heading` 属于不同命名空间，可以使用；不得使用 `lead`。
- 设计稿同时给出**原生字号 → 角色的替换对照表**，作为第 6 组批量替换的依据：
  - 有直接对应的：`text-xs` → caption 或 micro，`text-sm` → body，`text-base` → title，`text-xl` → 20 档，`text-2xl` → 24 档；
  - 需要设计判断的：`text-lg`（18px，没有对应档）、`text-3xl` / `4xl` / `5xl`（30 / 36 / 48）落到 display 还是 hero。
  对照表与新角色一起由使用者确认。之后按表替换属于「已有 token 之间的替换」，免设计稿。
- 实现：`:root` 中定义 `--fs-<角色>`、`--lh-<角色>` 及其 `-compact` 值；`@theme inline` 增加映射；`utils.ts` 的字号组加入新类名；
  `packages/ui/test` 断言每个角色在 default 与 compact 下都有值（字号与明暗无关，`.dark` 继承 `:root`）。

### 2. `native-font-size` 规则

- 匹配：tsx 的任意字符串片段中，以空白分隔的类名去掉前缀（`md:`、`hover:`、`max-sm:`、`@chat-message:` 等）后，
  等于 `text-(xs|sm|base|lg|xl|[2-9]xl)`（可带 `/行高` 后缀）。
- 扫描所有字符串片段，而不只是 `className` 属性，与 `color-literal` 一致，这样能覆盖 `cn()`、`cva()` 与常量中的类名。
  误报（例如文档字符串里出现 `text-sm`）用 `exceptions` 登记。
- 提示文字：「请使用字号角色 text-display / text-title / …（§3.2）」。角色列表从 `globals.css` 读取，新增角色后自动更新。

### 3. 间距阶梯与 `off-scale-spacing` 规则（先成文，后上检查）

- 设计稿给出允许的档位（Tailwind 间距单位）。数据参考，按候选档位 `0 px 0.5 1 1.5 2 3 4 6 8 12 16 24` 统计：
  模板 807 处间距类中，档位外约 76 处（2.5 有 20 处、5 有 24 处、10 有 17 处，其余为零星的 3.5、4.5、7、9、18、20、30、34）。
  最终档位以设计稿为准，规则落地时按实际档位重新统计。
- 规则覆盖 `p*`、`m*`、`gap*`、`space-x/y-*` 的数值档（含负值与前缀）；任意值已由 `arbitrary-class` 拦截。
- **评估结论：要拦，但只拦档位**。档位外的数值少，替换成本低。「区块之间该用几档」依赖语境，扫描器判断不了，写进 §3.4 由设计与评审把关。
  §3.4 与 §6.3 先合并（第 4 组），规则后上（第 5 组），二者互不阻塞第 3 组。

### 4. 断点与内容宽度

§6.3 用两张表成文，取值由设计稿确定。

- **断点表**：沿用 Tailwind 的 sm 640、md 768、lg 1024、xl 1280；容器查询 `--container-chat-message` 23rem 单独一行。
  每个断点列出换形态的组件。现有事实：
  - 侧边栏在 768 以下变为抽屉；
  - `EmbeddedChat` 在 768 以下变为底部抽屉；
  - 通知铃铛在 md 以下变为 Sheet；
  - `DailyClaimNotice` 在 640 以下变为紧凑形态；
  - 分页在 768 以下只显示三项。
- **内容宽度表**：每种页面模式（工作台、后台列表、表单、长文阅读、营销区块、对话）一个最大宽度。代码现状是 max-w-6xl 16 处、3xl 10 处、md 9 处等十余种。
  如果设计稿需要命名的宽度 token（例如 `--container-*`），按 token 新增处理，由使用者确认；只用 Tailwind 现有档位时，由设计师确认。
- B 组 §8.2 中「按断点换形态的组件」的临时列举，在本组合并时改为引用 §6.3。

### 5. 待替换清单只减不增

**不增：冻结的存量基线 `scripts/check-ui.pending-baseline.json`**

- 新规则合并时，由 `node scripts/check-ui.mjs --snapshot-baseline <规则>` 生成一次，按「文件 → 规则 → 原值 → 数量」记录当时的全部存量；之后只允许删减。
- 模板仓库中，`pendingReplacement` 的每一条都必须被基线覆盖：同一文件、规则、原值，数量不超过基线。新文件或更大数量直接报错。
- `check-ui.test.mjs` 写死一份基线上限快照（文件 → 规则 → 原值 → 数量），断言基线的每个三元组都在快照中、数量不超过快照。
  只比总数不够：总数不变时换条目或在同一文件内挪数量也会放宽基线。收紧不用改测试；
  要放宽基线，必须同时改快照，评审时一眼可见。
- 模板仓库按只有模板才有、生成器不交付的文件识别（`scripts/template-release.mjs`、`.github/workflows/template-release.yml`），
  不看包名，fork 或改名后仍识别为模板。模板仓库中出现 `.template-base.json` 时报错，且仍按模板执行基线检查，
  避免提交一个基准记录就切到衍生模式、跳过基线。

**只减：失效登记报错**

- 模板仓库（没有 `.template-base.json`）中，`pendingReplacement` 某条的数量大于实际匹配数时报错：
  「已替换 N 处，请运行 `--prune-pending`」；文件不存在时同样报错。
- `node scripts/check-ui.mjs --prune-pending` 按实际匹配数自动收紧或删除条目，基线同步收紧。
- 分批替换的 PR 都改 `check-ui.allow.json` 与基线文件。遇到冲突时取 main 的版本，再运行一次 prune，即得正确结果，不需要手工合并。
- 衍生项目中，模板清单的失效条目只给警告（项目可能改过模板页面）；项目自有清单的失效条目照常报错。

**衍生项目的存量登记**

- `node scripts/check-ui.mjs --write-pending <规则...>` 把当前未登记的违例，按同一格式写入 `check-ui.allow.local.json` 的 `pendingReplacement`，
  原因写「模板 <版本> 新规则的存量，同步时登记」。
- 命令只在衍生项目中可用，模板仓库中拒绝执行，避免绕过基线。
- 命令会登记该规则下的全部现有违例，包括项目新写的。因此只接受 `check-ui.mjs` 的 `RULE_SINCE` 中引入版本晚于 `.template-base.json` 版本的规则，
  即只在同步引入该规则的那次使用（template-sync 在验证全部通过后才更新基准，同步期间仍是旧版本）。新规则合并时在 `RULE_SINCE` 登记下一个发布版本。

**顺带清理**：现存 3 条指向 `apps/web/src/features/ai-media/tasks-page.tsx` 的失效登记由第 1 组删除；
`plugins/media` 中对应的 3 处与 `plugins/studio` 的 1 处任意值，随扫描范围扩大登记进基线。

### 6. 存量分批（第 6 组）

每批一个 PR，同时处理该批文件中的字号与档位外间距。如果间距规则尚未合并，就只处理字号，间距留给第二轮按同样的分组处理。

| 批 | 范围 | 原生字号（处 / 文件） | 验收重点 |
|---|---|---|---|
| R1 | `routes/admin/**` | 94 / 15 | 后台列表、详情；`models.tsx` 一个文件 27 处 |
| R2 | `features/admin/**`、`features/ai/admin-*`，加上其余应用页（app、account、auth、settings、ai、i18n 等） | 36 / 5 + 23 / 16 | 表单、对话页、登录页 |
| R3 | 营销与公开页（`features/marketing/**`、blog / guides / legal 路由、share-cards、growth） | 49 / 21 | 预渲染成功、Lighthouse SEO 与可访问性不下降（§5）、390 宽无横向滚动 |
| R4 | `plugins/**` | 13 / 若干 | 插件启用与停用两种构建都通过 |

- 数字是 2026-12-02 用正则统计的结果，实施时以扫描器生成的基线为准。
- 四批互不依赖，可以并行；合并顺序无要求，冲突按决策 5 处理。
- 每批替换后，按设计稿的对照表截图对照。替换本身免设计稿，由设计师评审截图：桌面与 390 宽，浅色与深色，证据写入 `EVIDENCE_DIR`。
  对照表没有覆盖的情况停下来问设计师，不自行决定。
- R3 涉及首页与定价页（核心流程），但只做「已有 token 之间的替换」，不算整体改版，不需要使用者确认。
  若替换后视觉明显变化（例如首屏标题从 48px 变为 hero 的另一个取值），由设计师判断是否请使用者看一眼。

### 7. 扫描范围扩到插件

`check-ui.mjs` 增加 `plugins/*/src` 与 `plugins/*/routes`，排除规则与 `apps` 相同。
插件 tsx 原本就属于模板 UI，受同一套设计规范约束。现有的 4 处任意值登记进基线（决策 5），不新增正式例外。

## 设计稿清单（四个 change 汇总）

按模板 0.11.4 的设计关卡：设计 token 的新增或修改由使用者确认；只用现有 token 的新组件、页面与规范由设计师确认。
全部由设计师 bot 出稿；画布副本与 PNG 按 B 组的新规则保存，并登记到 `docs/design-system/prototypes/README.md`。

| # | 设计稿 | 要定什么 | 用在哪个任务 | 谁确认 |
|---|---|---|---|---|
| D1 | 字号阶梯补档 | 新角色的名称（避开 `lead`）；各角色的字号与行高（default、compact）；hero 的手机与桌面取值；更新后的完整阶梯样张（浅色与深色，default 与 compact） | 本 change 2.1 → 3.1–3.3 | **使用者**（新增 token） |
| D2 | 原生字号 → 角色对照表 | 9 种原生字号各落到哪个角色，`text-lg`、`text-3xl` 至 `text-5xl` 的取舍；附 3 个代表页面替换前后的对照（后台详情、定价页、博客文章） | 本 change 2.1 → 第 6 组 | **使用者**（与 D1 一起确认，同一画布） |
| D3 | 间距阶梯 | 允许的档位；区块之间、卡片内、表单行、列表行的标准间距；在工作台页、后台列表、表单、营销区块四种页面上的示范 | 本 change 2.2 → 4.1、第 5 组 | 设计师（只选用现有间距档）；若提出新的间距 token，改由使用者确认 |
| D4 | 断点与内容宽度 | 断点表（每个断点下换形态的组件）；每种页面模式的内容最大宽度；768 宽下工作台与阅读器的示范画板 | 本 change 2.3 → 4.2 | 设计师（只用 Tailwind 现有档位）；若需要命名的宽度 token，改由使用者确认 |
| D5 | 空、加载、错误三个状态组件 | `EmptyState`（图标、一句话、一个主操作）、`Skeleton`（形状与组合）、`ErrorState`（说明、可选重试）的外观；在卡片内、整页、表格内三种场景；390 宽，浅色与深色；减少动态效果下的骨架屏 | `add-ui-state-components` 1.1 → 第 2 组 | 设计师（只用现有 token 的新组件）；若需新 token，该部分改由使用者确认 |

- 拿不准属于哪一类时，按使用者确认处理（§8.2）。
- D1 与 D2 放在同一画布，一次请使用者确认。D3 与 D4 可以放在同一画布，由设计师确认。
- D5 可以与 D1 至 D4 并行出稿。D5 只用现有字号角色，不依赖 D1。

## 衍生项目的影响

只读统计本机副本：xuanxue-saas 为 `main` d3ead4b3（模板 0.11.1），product-res 为 `main` bac5475（模板 0.7.2）。

| 项目 | 原生字号 | 字号角色 | 间距（候选档位外的数值） | 插件 |
|---|---|---|---|---|
| xuanxue-saas | 2 处 / 1 个文件 | 1031 处 | 约 420 / 2753 处：5 有 189 处、10 有 69、2.5 有 65、7 有 30、28 有 25、3.5 有 17 等 | 有 admin-mcp、agents、media，属于模板拥有的文件 |
| product-res | 607 处 / 101 个文件（`text-xs` 340、`text-sm` 176 等） | 281 处 | 约 95 / 1902 处 | 无 |

- **CI 会变红**：同步到含新规则的版本后，`pnpm check:ui` 在两个项目都会失败。
  模板拥有的文件若未被项目修改，由模板清单覆盖；项目自有文件以及改过的模板文件则会报错。
- **同步时的处理**（写进升级说明，template-sync 按升级说明执行）：
  1. 在同步分支运行 `node scripts/check-ui.mjs --write-pending native-font-size off-scale-spacing`，把存量写进项目自有清单；
  2. `pnpm check:ui` 通过后提交；
  3. 存量由项目按自己的节奏替换。
- **xuanxue 的营销字号作用域**：它在 `[data-surface="marketing"]` 中覆盖六个现有角色的 `--fs-*`。新增角色在该作用域里会取模板默认值。
  模板拥有的营销组件经 R3 替换为新角色后，xuanxue 若用到这些组件，需要在 brand.css 的营销作用域中补上新角色的取值（由使用者确认）。
  xuanxue 的首页与工具页是项目自有的，不受影响。
- product-res 停在 0.7.2，影响推迟到它同步到本版本时；它的存量最大，登记后可以长期保留，不阻塞同步。
- 模板清单的失效条目在衍生项目中只给警告（决策 5），不会因项目改过模板页面而变红。

## Risks / Trade-offs

**已知限制**（第 1 组评审记录，不在本 change 处理）：

- 扫描只覆盖 `.tsx`。`apps` 与 `plugins` 中 `.ts` 里的 cva 变体、样式常量等扫不到。
- 失效检查只针对 `pendingReplacement`。`exceptions` 指向的文件已不存在或已不违规时不报错。

- [使用者确认 D1、D2 需要时间，第 3、6 组因此等待] → 第 1 组与 D3、D4、D5 不受影响，可以先做。
- [正则匹配可能误报文档字符串中的类名] → 用 `exceptions` 登记；扫描器测试覆盖带前缀、`/行高` 后缀与模板字符串的情形。
- [批量替换引入视觉回归] → 每批都有截图对照与设计师评审；R3 额外跑预渲染与 Lighthouse。
- [基线常量写在测试中，仍可被人同时放宽] → 放宽需要同时改两个文件，评审规则写进 §9：基线只减不增，放宽须由使用者同意。

## Migration Plan

| 合并内容 | 发布 |
|---|---|
| 第 1 组 | 单独合并，PATCH，不影响衍生项目：插件扫描范围扩大时，模板插件文件的存量已登记 |
| 第 3、5 组（新规则） | 各自合并后随 MINOR 发布，升级说明要求衍生项目运行 `--write-pending` |
| 第 6 组 | 各批随后续 PATCH 发布 |

回滚：从 `RULES` 中移除对应规则即可停用，基线与清单保留无害。
