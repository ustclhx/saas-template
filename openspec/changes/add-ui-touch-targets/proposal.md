## Why

设计规范要求触控目标不小于 44px，但模板控件在手机上仍按鼠标尺寸绘制：
- 按钮 36 / 32 / 28；
- 输入框、选择器、标签页 36；
- 菜单项 36；
- 侧边栏条目 32。

现在只有零散的补丁：
- RadioGroup 用 `pointer-coarse:min-h-11`；
- 输入框字号用 `fieldTouchClass`；
- LanguageMenu 用 `max-md:h-11`；
- 部分页面在按钮上手写 `h-11`。

设计师 bot 出了三种方案。使用者 2026-12-02 在设计师的聊天中答复「两个问题都按你推荐的实现」，选定方案 A。
副本见 `docs/design-system/prototypes/touch-targets/`，原型索引已登记。

## What Changes

- **判断方式**：按指针类型判断（`pointer: coarse`，Tailwind 的 `pointer-coarse:` 变体），不按断点。
  手机和平板生效，窄的电脑窗口不变；鼠标设备上任何控件都不变。
- **常规尺寸外观长到 44**：
  - 改在 `packages/ui/src/lib/size-context.tsx` 中集中进行：`control` 默认档加 `pointer-coarse:h-11`，`segmentItem` 默认档加 `pointer-coarse:h-9`；
  - 由此自动生效：Input、Select 触发器与选项、Combobox 字段与选项、Tabs、Dropdown 菜单项、命令面板行、DropdownSearch 搜索框、LanguageMenu 触发器与菜单项；
  - Button 的 default、lg、icon 三档单独加（Button 不读 `control`）；
  - 另外单独改：Textarea 最小高度、多选 Combobox、侧边栏条目、分页、Checkbox / Switch 带标签的整行。
- **小号只扩大点击区域**：
  - Button 的 sm、compact、icon-sm、icon-compact，以及紧凑密度（`ui.density = compact`）下的按钮，外观不变；
  - 在触屏上用 `::after` 把点击区域扩到不小于 44×44（`::before` 已用作底色层）；
  - 新增相邻间距规则：两个触控目标的可见外框之间不小于 8px，排不开时只做纵向扩展；
  - 新增密集场景规则：表格行操作、卡片内小按钮。
- **统一已有的触控写法**：
  - RadioGroup、Switch 行、包住 Checkbox 的 Label 共用一个行高常量；
  - LanguageMenu 的 `max-md:h-11` 改为跟随 `control`；
  - 页面上按断点手写的 `h-11` 保留，逐个核对。
- **调用方用 className 改过尺寸的地方逐个处理**：触屏类名不会被 `cn()` 去重，这些控件在触屏上会被重新放大到 44。
  模板中有 5 处要补「触屏保持原样」的类名（清单见 tasks 第 3 组）。
- **测试与验收**：
  - `packages/ui/test` 增加触屏类名的断言；
  - 新增 Playwright 触屏截图脚本：390 宽，`hasTouch` 与 `isMobile` 让 `pointer: coarse` 生效，浅色与深色；
  - 脚本外加一张桌面截图，证明鼠标设备没有变化；截图写入 `EVIDENCE_DIR`；
  - 每个界面 PR 都附截图交设计师评审。
- **文档**：
  - `docs/design-system.md` 只改 §3.3 的 density 一行与 §4 的触控说明；
  - `packages/ui/UPSTREAM.md` 中受影响组件的「模板改动」列；
  - 重新生成 `components.lock.json`。
- 不新增、不修改设计 token：44 用现有的 `h-11` 档位写在组件里。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `design-system`：新增「触屏控件的触控目标」与「小号控件扩大点击区域且不覆盖相邻控件」两条要求。

## Impact

- 代码：
  - `packages/ui/src/lib/size-context.tsx`；
  - `packages/ui/src/components/` 中约 20 个组件：button、textarea、combobox、sidebar-menu、sidebar-core、pagination、checkbox、switch、label、radio-group、language-menu、input-message、embedded-chat、reader、language-prompt、message-feedback、daily-claim-notice 等；
  - `packages/ui/test`、`components.lock.json`、`UPSTREAM.md`；
  - 少量页面：`features/ai/subject-chat.tsx`、`plugins/media/src/web/ai-media/parameter-form.tsx`、`routes/app/$slug/billing.tsx`，以及排查清单中的页面；
  - 新增 `apps/web/e2e/touch-targets.spec.ts`。
- 页面（只在触屏上）：
  - 登录与注册、设置表单、后台筛选工具条、定价页与营销页按钮、标签页、下拉菜单明显变高，一个六个字段的表单约高 60px；
  - 表格行操作、卡片内小按钮、对话输入区的发送按钮外观不变。
- 衍生项目：同步后自动生效，没有开关，也无需改代码，但需要在手机上做视觉核对。
  product-res 有 7 处用 `className="h-8"` 压低 SelectTrigger，触屏上会变成 44（详见 design.md「衍生项目的影响」）。
- 与 `add-ui-scale-rules`、`add-ui-state-components` 同时修改 `packages/ui` 与同一批页面；合并顺序与冲突处理见 design.md。
