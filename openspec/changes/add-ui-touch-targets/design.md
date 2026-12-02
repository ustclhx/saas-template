## Context

动机与方案来源见 proposal.md。设计稿副本：
- `docs/design-system/prototypes/touch-targets/Main.dc.html`：方案对比与「方案 A 下各控件的取值」表；
- `docs/design-system/prototypes/touch-targets/Impact.dc.html`：390 宽前后对照。

下文的「Main 表」指前一个副本中的取值表。

现状（main 186989f7，2026-12-02 核对）：

**尺寸阶梯**：`packages/ui/src/lib/size-context.tsx:58-92` 的 `sizeMap` 有 default 与 compact 两档。

| 字段 | default | compact | 读取它的组件 |
|---|---|---|---|
| `control` | `h-9`（:63） | `h-7`（:80） | Input（`input.tsx:55`）、SelectTrigger（`select.tsx:259`）、Select 选项（`select.tsx:678`）、Combobox 字段（`combobox.tsx:923`）、Combobox 选项（`combobox.tsx:1572`）、Tabs 标签（`tabs.tsx:392`）、Dropdown 菜单项（`menu-item.tsx:190`）、命令面板行（`command-menu.tsx:1365`）、DropdownSearch 搜索框（`dropdown-search.tsx:345`）、LanguageMenu 触发器（`language-menu.tsx:67`） |
| `segmentItem` | `h-7`（:65） | `h-6`（:82） | 模板内无调用方（为分段标签预留，随 `sizeMap` 暴露给项目组件） |
| `controlHeight` | 36 | 28 | 模板内无调用方 |

**不读 `control`、自己写高度的组件**：

- Button：`button.tsx:59-67`。
  - 尺寸：default `h-9`、sm `h-8`、lg `h-10`、compact `h-7`、icon `size-9`、icon-compact / icon-sm `size-7`；
  - 未传 `size` 时跟随密度（:128-130）：compact 密度下为 `compact`；
  - 底色层画在 `::before` 上（:12-18），`::after` 空闲。
- Textarea：`textarea.tsx:51`，`min-h-[76px] py-[7px]`（compact `min-h-[64px] py-1`）。
- 多选 Combobox：`combobox.tsx:1014`，`min-h-9 py-[5px]`。
- 侧边栏：
  - 条目：`sidebar-menu.tsx:1109-1116`，default `h-8`，sm 与 compact `h-7`，lg `h-12`；
  - 子条目：`:1656`，`h-7`，sm 与 compact `h-6`；
  - 骨架：`:1472`；
  - 行操作：`:1307-1308`，`size-6`；
  - 分组标题：`sidebar-core.tsx:1611`，`h-8`；
  - 分组操作：`sidebar-core.tsx:1706-1710`，`size-6`；
  - 搜索框：`sidebar-core.tsx:1319`，`h-8`。
- 分页：`pagination.tsx:57`，`h-9`，页码 `w-9`（:63）。
- Checkbox：`checkbox.tsx:94`，`size-4` / compact 14px。外部用 `Label` 包住（`label.tsx:10`，`flex items-center gap-2`），也有页面把 Checkbox 与 Label 写成兄弟元素。
- Switch：整行是指针目标，`switch.tsx:324`，`py-2` / compact `py-1`，行高约 36。
- RadioGroup：`radio-group.tsx:393` 已是 `min-h-9 py-3 pointer-coarse:min-h-11`。

**已有的触控写法**：

- `type-scale.ts:111` 的 `fieldTouchClass = 'pointer-coarse:text-[16px]'`：触屏输入框字号 16px，防 iOS 缩放；
- `radio-group.tsx:393` 的 `pointer-coarse:min-h-11`；
- `sidebar-core.tsx:1641` 的分组操作在触屏上常显（`pointer-coarse:w-6 pointer-coarse:opacity-100`）；
- `language-menu.tsx:106` 的菜单项 `max-md:h-11`：这一处按断点而不是按指针判断；
- 页面与插件中按断点或无条件手写 44 的有 13 处。例如：
  - `features/notifications/bell.tsx:245,266,419`；
  - `plugins/studio/src/web/gallery/work-page.tsx:157,177,188,196`；
  - `plugins/agents/src/web/{list-page.tsx:300,new-dialog.tsx:135,145,tool-cards.tsx:159,168}`；
  - `packages/ui/src/components/language-prompt.tsx:120`（关闭按钮 `max-md:size-11`）。

**`cn()` 的合并规则**：tailwind-merge 把 `h-8` 与 `h-9` 视为冲突、保留后者，但把 `pointer-coarse:h-11` 视为另一个变体，不会去掉。
所以组件内加了 `pointer-coarse:h-11` 后，调用方用 `className="h-8"` 压低的控件，在触屏上仍会被放大到 44。

## Goals / Non-Goals

**Goals:**

- 默认密度下，常规控件在触屏上外观 44（规格「触屏控件的触控目标」）；小号与紧凑按钮外观不变、点击区域不小于 44×44；鼠标设备上零变化。
- 触屏相关的类名集中在 `size-context.tsx` 一处定义，组件只引用常量，不各写一套。
- 每个风险位置都在 tasks 中有文件与行号，实现时逐个核对，并附截图。

**Non-Goals:**

- 不新增、不修改设计 token（44 用 `h-11` 档位）。
- 不加「保留旧外观」的配置开关（方案第 8 点，这次不做）。
- 不改纯文字链接（营销页导航、页脚、`underline` 按钮）的触控区域。它们不属于方案列出的控件，排查清单里只记录不改，另行立项。
- 不改 Badge、头像、徽标等非交互元素。

## Decisions

### 1. 判断方式：`pointer-coarse:` 变体

- 统一用 Tailwind v4 内置的 `pointer-coarse:`（`@media (pointer: coarse)`），与 RadioGroup、`fieldTouchClass` 一致。
- 不用 `max-md:`：窄的电脑窗口不变，横屏平板也生效（方案第 1 点）。
- 不用 `any-pointer-coarse:`：带触屏的笔记本主指针是鼠标，按主指针判断才能做到「鼠标设备全部不变」。

### 2. `size-context.tsx` 的类名组织

在 `sizeMap` 旁边新增三个模块常量，与 `fieldTouchClass` 一样从 `size-context.tsx` 导出（不进包主入口）：

| 常量 | 取值 | 用途 |
|---|---|---|
| `touchHitClass` | `pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-1/2` | 以控件为中心、至少 44×44 的点击区域；控件本身已不小于 44 时与控件重合，没有副作用 |
| `touchHitYClass` | 同上，但只有 `after:min-h-11`，宽度为 `after:w-full` | 只做纵向扩展，用于横向排得很紧、又不能加大间距的一组图标按钮（决策 5） |
| `touchRowClass` | `pointer-coarse:min-h-11` | 带标签的整行（RadioGroup 行、Switch 行、包住 Checkbox 的 Label） |

`sizeMap` 的字段：

| 字段 | default | compact | 说明 |
|---|---|---|---|
| `control` | `h-9 pointer-coarse:h-11` | `h-7`（不变） | 自动带上 Context 表中「读取 `control`」的全部组件 |
| `segmentItem` | `h-7 pointer-coarse:h-9` | `h-6`（不变） | `segmentPad` 的 `p-1` 加 36 正好是 44（Main 表「Tabs 内项 28 → 36」） |
| `controlHeight` | 36（不变） | 28（不变） | 注释写明「触屏上 default 为 44」；数值字段不随媒体查询变，不新增字段 |

- **与 compact 的关系**：
  - compact 档的 `control` 与 `segmentItem` 不加触屏变体，外观不变（方案第 4 点）；
  - 点击区域由各组件按决策 3、4 加 `touchHitClass`。
  - `<input>` 与 `<textarea>` 是替换元素，没有 `::after`，见「Risks」。
- **与 `fieldTouchClass` 的关系**：字号与高度是两件事，`fieldTouchClass` 留在 `type-scale.ts` 不动。触屏上字段为 44 高、16px 字，正好去掉 Impact 副本所说的「36 高配 16px 偏挤」。
- **与 RadioGroup 的关系**：`radio-group.tsx:393` 的 `pointer-coarse:min-h-11` 改为引用 `touchRowClass`，取值不变。
- **与 LanguageMenu 的关系**：
  - `language-menu.tsx:106` 的 `className="max-md:h-11"` 删除。菜单项经 `control` 在触屏上已经是 44；
  - 窄的电脑窗口回到 36，与其他菜单一致；
  - 设计规范 §4 中「手机行高 44px」改为「触屏行高 44px」。

### 3. 各组件：自动生效与单独修改

**改 `control` 后自动生效**（不改组件文件，只在 UPSTREAM.md 的「模板改动」列补一句）：

- Input：`input.tsx:55`。`type="file"` 的 `py-[7px]` 需按 44 高补为 `pointer-coarse:py-[11px]`，所以 Input 实际也要改一行。
- SelectTrigger：`select.tsx:259`。
- Select 选项：`select.tsx:678`。
- Combobox 单选字段：`combobox.tsx:923`。
- Combobox 选项：`combobox.tsx:1572`。
- Tabs 标签：`tabs.tsx:392`。焦点环用 JS 量取标签的矩形（`tabs.tsx:265-280`），随高度变化，不需要改。
- Dropdown 菜单项：`menu-item.tsx:190`。DropdownSub 经 MenuItem 渲染，同样生效。
- 命令面板行：`command-menu.tsx:1365`。
- DropdownSearch 搜索框：`dropdown-search.tsx:345`。
- LanguageMenu 触发器与菜单项：`language-menu.tsx:67`，菜单项经 MenuItem。

**单独修改**：

| 组件 | 文件与行 | 触屏上的做法 |
|---|---|---|
| Button default | `button.tsx:60` | `h-9 pointer-coarse:h-11` |
| Button lg | `button.tsx:62` | `h-10 pointer-coarse:h-11` |
| Button icon | `button.tsx:64` | `size-9 pointer-coarse:size-11` |
| Button sm、compact、icon-sm、icon-compact | `button.tsx:61,63,65,66` | 外观不变；基础类加 `touchHitClass`（对所有尺寸都加，控件已是 44 时无副作用），因此紧凑密度下自动选用的 `compact` 尺寸也覆盖 |
| Textarea | `textarea.tsx:51` | default 加 `pointer-coarse:min-h-[84px] pointer-coarse:py-[11px]`（三行 60 + 上下各 11 + 边框 2，第一行与 44 高 Input 的文字对齐）；compact 不变 |
| 多选 Combobox | `combobox.tsx:1014` | default 加 `pointer-coarse:min-h-11 pointer-coarse:py-[9px]`（一行 24px 标签在 44 内居中）；compact 不变 |
| 侧边栏条目 | `sidebar-menu.tsx:1109-1116` | default `h-8` 加 `pointer-coarse:h-11`；lg 的 `h-12` 不变；sm 与 compact 见决策 6 |
| 侧边栏子条目 | `sidebar-menu.tsx:1656` | default `h-7` 加 `pointer-coarse:h-11`；sm 与 compact 见决策 6 |
| 侧边栏骨架 | `sidebar-menu.tsx:1472` | 与条目同高：default 加 `pointer-coarse:h-11`，加载完成时不跳动 |
| 侧边栏行操作、分组操作 | `sidebar-menu.tsx:1307-1308`、`sidebar-core.tsx:1706-1710` | 外观 `size-6` 不变，加 `touchHitYClass`：行高已是 44，纵向扩满整行；多个分组操作横向只隔 4px，所以只做纵向扩展（决策 5） |
| 侧边栏分组标题 | `sidebar-core.tsx:1611` | 可折叠时它是按钮：加 `pointer-coarse:h-11`；不可折叠时是纯文字（`:1665`），不改 |
| 侧边栏搜索框 | `sidebar-core.tsx:1319` | default `h-8` 加 `pointer-coarse:h-11` |
| 分页 | `pagination.tsx:57,63` | `itemClass` 加 `pointer-coarse:h-11`，`numberClass` 加 `pointer-coarse:w-11`；手机只显示上一页、当前页、下一页（`:142`），390 宽放得下 |
| Checkbox | `checkbox.tsx:94` | 方框不变，加 `touchHitClass`：没有标签的复选框（如 DataTable 选择列 `data-table.tsx:224,276`）点击区域为 44×44 |
| Label（包住 Checkbox 的整行） | `label.tsx:10` | 加 `pointer-coarse:has-[[data-slot=checkbox]]:min-h-11`，与 `touchRowClass` 同值，写成带 `has-` 条件的形式；不含复选框的 Label 不变 |
| Switch 行 | `switch.tsx:324` | default 加 `touchRowClass`；不带标签（只有 `aria-label`）的开关行同时加 `touchHitClass`；compact 见决策 6 |
| RadioGroup 行 | `radio-group.tsx:393` | 改为引用 `touchRowClass`，取值不变；compact 见决策 6 |
| LanguageMenu 菜单项 | `language-menu.tsx:106` | 删除 `max-md:h-11`（决策 2） |
| Dialog、Sheet、Toast 关闭按钮 | `dialog.tsx:226`、`sheet.tsx:241`、`toast.tsx:242` | 都是 icon-sm，经 Button 自动扩展；距面板边缘 12 / 12 / 8px，不小于扩展量 8，不会被面板裁切，不改 |

**组件内部用 className 压低尺寸、需要补「触屏保持原样」的地方**（规格「调用方改过尺寸的控件在触屏上保持原样」）：

| 位置 | 现状 | 做法 |
|---|---|---|
| `input-message.tsx:282` 发送按钮 | `size="icon"` + `size-8` | 加 `pointer-coarse:size-8`，外观不变，`touchHitClass` 给 44×44（方案第 5 点「对话输入区的发送按钮基本不变」） |
| `embedded-chat.tsx:268` 面板关闭按钮 | `size="icon"` + `size-8` | 同上 |
| `reader.tsx:194` 导出按钮 | `size="sm"` + `max-md:size-9` | sm 在触屏上外观不变，`max-md:size-9` 照旧；不改 |
| `language-prompt.tsx:107,120` | sm + `max-md:h-10`，icon-sm + `max-md:size-11` | 均为小号，外观不变；不改，截图核对 |

### 4. 页面上的同类问题

- 页面用 className 压低常规控件的位置（2026-12-02 用 AST 扫描 `apps/web/src`、`plugins`）：
  - `features/ai/subject-chat.tsx:287,323`：两个 icon 按钮 `size-8`。加 `pointer-coarse:size-8`。
  - `plugins/media/src/web/ai-media/parameter-form.tsx:148`：`<Input type="checkbox" className="h-4 …">`。触屏上会被放大成 44 高的原生复选框。改用 `Checkbox` 组件；如果表单序列化依赖原生 `<input>`，就加 `pointer-coarse:h-4`，二选一，实现时按表单提交方式确定。
- 页面上已手写的 44（Context 中的 13 处）全部保留。原因：
  - 它们是已确认设计稿中的手机形态，按断点生效，窄电脑窗口下仍是 44，与本 change 的判断方式不同；
  - 改掉会改变已确认的外观。
  - 在触屏上它们与新规则的结果相同（都是 44），不冲突。
- 页面中自写的 `<button>` 不随组件变化，逐个核对（tasks 5.4）：
  - `features/app-shell/sidebar-layout.tsx:311,402`：侧边栏底部的空间入口与账户入口，`py-1.5` 约 36 高；
  - `features/notifications/bell.tsx:377`；
  - `plugins/admin-mcp/src/web/api-tokens-page.tsx:584`；
  - `plugins/studio/src/web/admin-studio-page.tsx:510`（`size-12`，已达标）；
  - `plugins/agents/src/web/new-dialog.tsx:57`（`min-h-11`，已达标）；
  - `features/deletion/deletion-section.tsx:90`、`features/notifications/center.tsx:146`：下划线文字按钮，属于 Non-Goals，只记录。

### 5. `::after` 扩大点击区域：间距与密集场景规则

**扩展量**：每边扩展 (44 − 该方向尺寸) / 2。

| 尺寸 | 每边扩展 |
|---|---|
| sm 高 32 | 纵向 6；横向通常为 0（带文字的按钮宽度已超过 44） |
| compact 与 icon-sm 28 | 8 |
| icon-sm 宽 28 | 横向 8 |
| 侧边栏操作 24 | 10 |
| Checkbox 16 | 14 |

**规则 1：相邻触控目标的可见外框之间不小于 8px（横向与纵向都算）。**

- 满足时，模板中最常见的小号控件（扩展量不超过 8）的扩展区不会盖住邻居的可见区域；两个扩展区在间隙里互相重叠时，间隙中的点击归 DOM 顺序靠后的一个，两者都不会被误触。
- 扩展量超过 8 的控件（侧边栏操作 24、Checkbox 16），对邻居还要按扩展量核对，必要时按规则 2 处理。
- 这是方案第 2 点「左右相邻的小按钮间距不小于 8」的推广。

**规则 2：间距不足 8 时，按顺序选一种处理，不允许静默保留。**

1. 只在触屏上加大间距，例如 `gap-1 pointer-coarse:gap-2`。外观只在触屏上变，截图交设计师。
2. 不能加大间距（例如一排紧密的图标工具条）时，改用 `touchHitYClass`，只做纵向扩展；横向点击区域保持可见宽度，并在 PR 中写明这是规范的例外。
3. 以上都不合适时，把小号控件换成常规尺寸，在触屏上变为 44。这会改变外观，需要设计师确认。

**规则 3：滚动或裁切容器。** `overflow-hidden`、`overflow-auto` 的祖先会裁掉超出边缘的扩展区。

- 小号控件距这类容器的内边缘应不小于它的扩展量。
- 达不到时，给容器内边距，或改用规则 2 的第 2 种处理。
- 已知不受影响：
  - DataTable 外框 `overflow-x-auto`（`data-table.tsx:216`）：单元格 `px-3 py-2`，大于扩展量；
  - Tabs 列表 `overflow-x-auto -my-1 py-1`：标签外观长高，不靠扩展。

**密集场景**：

- **表格行操作**：
  - 默认密度下，单元格 `py-2` 加 sm 按钮 32，行高 48，行距 ≥ 44，上下两行的扩展区不重叠，满足规则 1；
  - 紧凑密度下单元格 `py-1`（`data-table.tsx:157`）加 compact 按钮 28，行高 36，上下两行按钮的可见间距 8，正好满足规则 1；
  - 行内多个操作按钮横向间距必须 ≥ 8（`gap-2`）。
- **卡片内小按钮**：
  - 卡片内边距 ≥ 8 时，扩展区留在卡片内；
  - 卡片是 `overflow-hidden` 且按钮贴边时，按规则 3 处理。
- **表单内的 Checkbox 列表**：
  - Label 行高 44，上下相邻的整行互相接触但不重叠，满足规则 1；
  - 页面上 Checkbox 与 Label 写成兄弟元素的地方，改成 Label 包住 Checkbox（`routes/app/$slug/billing.tsx:421-432`），否则整行不可点。

**检查方法**：

- 不加自动规则。间距是否足够依赖布局，静态扫描误报多。
- 本规划用一次性的 AST 扫描（同一父元素下 ≥ 2 个小号按钮且 gap 小于 8）得到 tasks 4.6、5.1 的清单，扫描工具不提交。
- 实施时用 tasks 中给出的 grep 命令复核，再用触屏截图的点击区域叠加图（决策 8 的 `TOUCH_HIT_OVERLAY=1`）逐页目视核对。

### 6. 紧凑密度下的列表行（选 A，使用者已确认）

- 方案第 4 点「紧凑模式外观不变，只把点击区域扩到 44」对按钮、单个开关等独立控件可行。
- 但上下紧挨的列表行做不到：
  - 这些列表行包括 Select、Combobox、Dropdown、命令面板的选项，侧边栏条目，RadioGroup 行；
  - 行与行之间没有间隙，向上下各扩 8px 必然盖住邻行的可见区域，违反规则 1。
- 模板中确有这种情况：对话输入区的模型选择器是 `Select size="compact"`（`features/ai/model-picker.tsx:42`），它的选项行在触屏上是 28。

**建议**：上下堆叠的列表行在触屏上不分密度一律 44，即 compact 档另设 `row: 'h-7 pointer-coarse:h-11'`，选项行改读 `row`。

- 选项都在弹出层里，变高不影响页面布局；
- 侧边栏在手机上是抽屉，同理；
- 独立控件（按钮、单个开关、触发器）仍按方案第 4 点只扩点击区域。

**代价**：`size-context.tsx` 注释所说「弹出行与触发器共用 `control`、高度一致」的约定在 compact 触屏下不再成立（触发器 28，选项 44）。

**设计师 2026-12-02 选 A**：上下紧挨的列表行（Select、Combobox、Dropdown、命令面板的选项，侧边栏条目，RadioGroup 行）在触屏上不分密度一律 44；
独立控件（按钮、输入框、单个开关等）在紧凑密度下仍按方案第 4 点外观不变、只扩点击区域。

理由：
- 堆叠的列表行之间没有间隙，扩大点击区域必然盖住邻行，违反规则 1，方案第 4 点对它们做不到；
- 选项在弹出层里、侧边栏在手机上是抽屉，变高不影响页面布局；
- 独立控件之间有间距，可以只扩点击区域，保住紧凑密度的外观。

**使用者已确认**（2026-12-02，在设计师的聊天中答复）：「按你的建议执行吧」。
- 这是对画布 Main 表中「紧凑密度外观不变」一行的修订：堆叠的列表行在触屏上一律 44，独立控件仍只扩点击区域；
- 原型索引「控件触屏高度」一行的「确认者与依据」已补记，副本与规格不同时以规格为准；副本文件不改。

### 7. 测试

- `packages/ui/test/touch-targets.test.tsx`（新）：用 SSR 渲染断言类名。
  - 断言内容：
    - default 档的 Input、SelectTrigger、Tabs 标签、MenuItem、Button default / lg / icon 含 `pointer-coarse:h-11`（或 `size-11`）；
    - compact 档不含；
    - Button sm / icon-sm / compact 含 `touchHitClass`；
    - Label 包住 Checkbox 时含触屏行高类；
    - `cn('h-9 pointer-coarse:h-11', 'h-8')` 保留 `pointer-coarse:h-11`。最后这一条把决策 4 的前提固定成测试。
  - jsdom 不计算媒体查询，所以不断言像素。
- `apps/web/e2e/touch-targets.spec.ts`（新，tasks 第 2 组）：在真实浏览器里断言计算后的高度（决策 8）。

### 8. 验收截图脚本

- **位置**：`apps/web/e2e/touch-targets.spec.ts`，由独立的 `apps/web/playwright.touch-targets.config.ts` 运行（沿用默认配置的本地服务与夹具）。
  - 只在本地按需运行。默认配置忽略该用例：PR 的 CI 只跑 smoke 配置，Nightly 跑默认配置的完整 e2e，两者都不带上它。
  - 运行命令：`pnpm --filter @saas/web exec playwright test -c playwright.touch-targets.config.ts`。
- **触屏模拟**：在 Chromium 下用 `test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })`。
  - 用例开头断言 `matchMedia('(pointer: coarse)').matches === true`，断言失败就停下，不出截图，避免把鼠标模式的截图当成触屏证据。
  - 不用 `devices['iPhone 13']`：它默认 WebKit，CI 与本地只安装了 Chromium（`docs/ci.md`「install-chromium」）。
- **页面**（浅色与深色各一张；深色用 `colorScheme: 'dark'`）：
  1. 登录页 `/login`；
  2. 空间设置 `/app/$slug/settings`，经 `register()` 夹具建用户；默认单租户（`tenancy.multiTenant: false`）下只有席位与成员列表；
  3. 设置表单 `/account`（个人资料表单：输入框与保存按钮），补足上一项在默认配置下没有表单控件的缺口；
  4. 后台列表 `/admin/feedback`：有筛选工具条（`data-table.tsx:353`）与行操作 sm 按钮（`routes/admin/feedback.tsx:227,256`）；用 `fixtureDb()` 写一条反馈，并沿用 `admin-*.spec.ts` 的管理员夹具；
  5. 定价页 `/pricing`；
  6. 工作台手机抽屉：`/app/$slug` 点 `SidebarTrigger`（`features/app-shell/sidebar-layout.tsx:163`）；
  7. 打开的下拉菜单：在抽屉中打开账户菜单（`sidebar-layout.tsx:399`）；
  8. 桌面对照：用默认桌面设备（无 hasTouch）在 1440×900 下截登录页与后台列表，断言 Button default 与 Input 的高度仍是 36。
- **断言**（触屏组）：
  - 登录页提交按钮与输入框的 `getBoundingClientRect().height === 44`；
  - 后台列表行操作按钮的高度仍是 32；
  - 打开的菜单中每个 `[role=menuitem]` 高度 ≥ 44。
- **点击区域叠加图**：设置 `TOUCH_HIT_OVERLAY=1` 时注入一段样式，给 `::after` 画半透明底色，另存一组带 `-hit` 后缀的截图，供核对规则 1。
- **证据目录**：
  - 截图写入 `${EVIDENCE_DIR:-test-results/evidence}/touch-targets/<git 短 SHA>/`，命名为 `<页面>-<mobile|desktop>-<light|dark>[-hit].png`；
  - 提交到私有证据库，PR 只引用路径。
  - 第 2 组先在 main 上跑一次，作为「改动前」基线：共 16 张（触屏 7 页 × 浅色与深色，桌面 2 页 × 浅色），`-hit` 叠加图另计。

### 9. 文档与指纹清单

- `docs/design-system.md` 只改两处：
  - **§3.3**：表格 `density` 一行的「作用」列补「触屏上 default 档常规控件为 44px，compact 档只扩大点击区域（§4 触控目标）」；
  - **§4**：「规则」列表加一条「触控目标」，内容为决策 1、5 的规则摘要，并引用原型索引的 touch-targets 一行；LanguageMenu 一条中的「手机行高 44px」改为「触屏行高 44px」。
- `packages/ui/UPSTREAM.md`：受影响的每个组件在「模板改动」列补一句「触屏（`pointer-coarse`）上 …」。`size-context.tsx` 一行由「仅统一适配规则」改为列出新增常量与 `control`、`segmentItem` 的触屏档。
- 每个改组件的 PR 都运行 `pnpm ui:lock`；冲突按并行计划 §3 第 8 条重新生成。

## 与本线其他 change 的关系

| change | 改动的共享文件 | 与本 change 的重叠 | 处理 |
|---|---|---|---|
| `add-ui-scale-rules` 第 3 组（字号角色与 `native-font-size`） | `globals.css`、`lib/utils.ts`、`check-ui.mjs`、`/dev/ui` | 无文件重叠 | 互不阻塞 |
| `add-ui-scale-rules` 第 4、5 组（§3.4 间距阶梯、`off-scale-spacing`） | `docs/design-system.md` §3.4、§6.3，`check-ui.mjs` | 本 change 引入 `pointer-coarse:gap-2`、`pointer-coarse:py-[11px]` 等类名 | `packages/ui/src/components` 不受 `check-ui` 扫描；§3.4 已于 #559 合并，`2`（8px）在允许档位内，且语境表写明「按钮之间」用 8，与规则 1 一致；页面中新增的 `pointer-coarse:gap-2` 不会被 `off-scale-spacing` 拦截 |
| `add-ui-scale-rules` 第 6 组（R1–R4 存量替换） | 后台、应用页、营销页、插件页面 | 本 change 第 5 组也改其中少数页面（tasks 5.2–5.4 列出的文件） | 两边都是小范围行内修改，后合并的一方 rebase 时手工合并。R1–R4 每批都要截图，**建议本 change 第 3 组先于 R1–R4 合并**，这样存量替换的截图已经是触屏新外观，设计师只需对照一次 |
| `add-ui-state-components` 第 2 组（三个状态组件） | `packages/ui/src/components/page-states.tsx`（新）、`src/index.ts`、`UPSTREAM.md` 文件清单、`components.lock.json`、§4 新增小节与 §6.4 | `UPSTREAM.md` 与 `components.lock.json`；§4 同一节的不同段落 | `ErrorState` 的重试按钮用 Button，自动得到触屏行为。`components.lock.json` 冲突时重新生成；UPSTREAM.md 两边改的是不同的行，按行合并；§4 本 change 只加一条「规则」列表项、改 LanguageMenu 一句，不动对方的新小节 |
| `add-brand-contrast-check` | §3.3 对比度一句、§9.1、§9.2 | §3.3 同一小节的不同位置（对方改表格下方的对比度一句，本 change 改表格中 density 一行） | 按行合并 |
| `update-ui-design-gate-coverage`（B 组） | §6.2、§8.2、ui-design 技能 | 无 | 互不影响 |

**建议合并顺序**：
1. 本 change 第 2 组（截图脚本，只新增文件）随时可合并；
2. 本 change 第 3 组；
3. `add-ui-state-components` 第 2 组与本 change 第 4、5 组，顺序不限；
4. `add-ui-scale-rules` 第 6 组。

`add-ui-scale-rules` 第 3–5 组与本 change 互不阻塞，顺序不限。

**章节占用**：本 change 只改 `docs/design-system.md` 的 §3.3 density 一行与 §4 的触控说明（新增「触控目标」一条、LanguageMenu 一句）。

## 衍生项目的影响

**同步后自动生效，没有开关**：
- 所有经 `@saas/ui` 使用的控件在触屏上按本 change 变化；
- 项目在 `packages/ui/src/project/` 中的自有组件如果读 `sizeMap.control`，也随之变化（xuanxue-saas 有 11 个项目组件，product-res 有 3 个，同步时逐个确认）。

本机副本只读统计（2026-12-02）：

| 项目 | 模板版本 | 受影响位置 |
|---|---|---|
| xuanxue-saas `main` d3ead4b3 | 0.11.1 | 5 处 `Button className="h-11"` / `h-12`（`features/profiles/*`），触屏上不变（已是 44 以上）；`language-controls.tsx:103` 的 `h-9` 写在自有元素上，不受影响；`billing-return.tsx:159` 的 `min-h-11` 不受影响 |
| product-res `main` bac5475 | 0.7.2 | 7 处 `SelectTrigger className="h-8 w-full text-caption"`（`features/config/config-page.tsx:511,530,695,709,759`、`features/category/list-page.tsx:294`、`report-page.tsx:859`）：触屏上会从 32 变成 44。若要保持 32，项目加 `pointer-coarse:h-8`，并得到 `touchHitClass` 之外的点击区域（SelectTrigger 是按钮，可在项目侧加）；由项目自己决定 |

**同步时的截图**（template-sync 在同步分支上用本 change 的截图方式：390 宽触屏模拟，浅色与深色）：

- xuanxue-saas：首页、八字或工具页的表单、个人档案页（`features/profiles`）、登录、工作台手机抽屉与账户菜单、对话页（模型选择器与发送按钮）；
- product-res：配置页（`features/config/config-page.tsx`，含上述 SelectTrigger）、类目列表与报告页、登录、工作台手机抽屉；它停在 0.7.2，影响推迟到同步至本版本时。

截图写入各自的证据库，交设计师看。

## 升级说明的判断

**结论：不算破坏性变更（`breaking: false`），但必须写「需要视觉核对」。**

- 按 `docs/upgrades/README.md`，「必须手动修改配置或代码、新增必填密钥 / 绑定、删除或重命名能力」才算不兼容。
  本 change 不要求任何动作：没有新配置、没有 API 改名、`className` 照常生效，同步后直接可用。
- 外观在触屏上改变，可能让项目自有的固定高度布局多出 8px，或让项目用 className 压低的控件在触屏上重新变大。
  这些是视觉核对项，不是必须的代码修改，项目可以接受新外观。
- 说明中「必须执行的动作」写「无」；在概要与「行为变化」中写明：
  - 触屏外观变化与鼠标设备不变；
  - 两个 grep 命令：一个找 `className` 中压低高度的 Button、Input、SelectTrigger，一个找 `gap-0.5` / `gap-1` 的小按钮组；
  - 按上节的页面截图核对。
- 版本级别：
  - 单独发布时是 PATCH；
  - 与 `add-ui-scale-rules` 第 3 或第 5 组（MINOR、需要动作）同一版本发布时，随之为 MINOR，本节内容作为该版本说明中的一段。

## Risks / Trade-offs

- [紧凑密度下的 `<input>` / `<textarea>` 无法用伪元素扩大点击区域] → 方案第 4 点对它们做不到。
  - 模板默认密度是 default，模板内只有 `/dev/ui` 预览使用 compact Input；
  - 在 §4 触控目标一条中写明「compact 档的输入框在触屏上点击区域为 28，项目在触屏为主的页面不要用 compact 输入框」；
  - 衍生项目两个都用 default 密度。
- [紧凑密度的列表行按方案字面做会重叠] → 决策 6：设计师选 A，使用者已确认，由 4.5 实施。
- [`pointer-coarse` 判断与真实设备不一致：带触屏的 Windows 笔记本、iPad 外接鼠标] → 按主指针判断是有意的选择（决策 1）。
  外接鼠标的 iPad 主指针仍是 coarse，会显示 44，可以接受。
- [调用方的 className 压低被触屏类名覆盖] → 决策 3、4 列出了模板中的全部位置；`touch-targets.test.tsx` 固定这条合并规则；升级说明给衍生项目 grep 命令。
- [固定高度顶部条放不下 44 的控件]：
  - 工作台顶部条是 `h-14`（56，`sidebar-layout.tsx:162`），内含 SidebarTrigger（icon，触屏 44）、通知铃铛（icon 44）与页面经 AppShellBar 放入的按钮，上下各余 6px，放得下；
  - 营销页页头是 `min-h-14`（`site-header.tsx:14`），内含两个 sm 按钮，外观不变；
  - 对话页标题行 `min-h-12`（`features/ai/chat-page.tsx:102`、`plugins/agents/src/web/chat-page.tsx:201`）是最小高度，会随内容长高；
  - 都列进 tasks 5.3 截图核对。
- [390 宽下一行三个以上常规按钮折行] → 触屏上文字按钮只长高、不变宽（左右内边距不变），变宽的只有 icon 按钮（36 → 44）与分页页码。
  - 扫描到的「一行三个以上常规按钮」位置都不会同时渲染，或已是 44（见 tasks 5.2）；
  - `AdminPage` 的 actions 都是 sm 按钮；
  - 13 处 `DialogFooter` / `AlertDialogFooter`（`dialog.tsx:247`，`flex justify-end gap-2`，不折行）都不超过两个按钮。
  - 仍按截图核对，必要时由设计师决定改为折行或改小号。
- [截图在 Chromium 触屏模拟下得到，与 iOS Safari 有差异] → 按 §8.4，真机不作为前置条件，交付中记为「未在真机验证」。

## Migration Plan

- 第 2 组只新增测试与脚本，随时合并，不发布。
- 第 3 至 5 组合并后，随下一个模板版本发布（级别见上节），升级说明写「需要视觉核对」。
- 回滚：撤销 `size-context.tsx` 中的触屏档与各组件新增的 `pointer-coarse:` 类名即可，没有数据与配置迁移。
