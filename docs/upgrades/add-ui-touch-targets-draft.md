---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（add-ui-touch-targets 任务 6.1）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。没有必须执行的动作，breaking 为 false：
单独发布为 PATCH；与 add-ui-scale-rules（MINOR、需要动作）同一版本发布时随之为 MINOR，本文内容并入该版本说明的一段。
-->

## 概要

PATCH（与 `add-ui-scale-rules` 同版本发布时随之为 MINOR）。**控件触屏高度**（OpenSpec `add-ui-touch-targets`，
设计稿见 [原型索引](../design-system/prototypes/README.md)「控件触屏高度」一行，规则见 [设计规范 §4 触控目标](../design-system.md#4-组件用法)）。

按指针类型判断（CSS `pointer: coarse`，Tailwind 的 `pointer-coarse:` 变体），不按断点：手机与平板生效，窄的电脑窗口不变。

1. **触屏外观变化**（只在 `pointer: coarse` 下）：
   - Button 常规 / 大号、Input、Select 触发器、Combobox 字段由 36（大号 40）变为 44，图标按钮 44×44；Textarea 最小高度同步；
   - Tabs 整条 36 → 44、标签 28 → 36；菜单项与下拉、Select、Combobox、命令面板的选项行 32 → 44（紧凑密度下的选项行也是 44）；
   - 侧边栏条目、分页项为 44；带标签的 Checkbox / Switch / RadioGroup 整行可点、行高不低于 44；
   - Button 小号（32）、`icon-sm` 与 `compact`（28）、紧凑密度的独立控件：外观不变，点击区域用 `::after` 扩到 44；
   - 页面层：认证页文字链接、面包屑、推荐追问药丸、「Thought for … seconds」、DataTable 行选择复选框等小目标扩大点击区域；
     公开页页头导航触屏上撑到 44（手机页头高约 16）；对话页「全部对话」返回链接、工作台抽屉底部入口、通知行为 44。
   - 后台手机导航（32 高、间距 4）保持不变，是 §4 写明的已知例外。
2. **鼠标设备不变**，例外只有设计师要求的一条规则「和输入框、选择器并排在同一行的按钮用常规尺寸」：
   DataTable 筛选条的 Apply、Reset 与模型回退参数映射行的 Remove mapping 在鼠标设备上由 32 变为 36（与输入框同高）。
   另外媒体参数表单的布尔字段由原生复选框改为共享 Checkbox。
3. **新导出**：`@saas/ui` 包入口导出 `touchHitClass`（以控件为中心扩到 44×44）与 `touchHitYClass`（只纵向扩到 44）。
   项目页面里自写的小目标（文字链接、紧凑触发器等）可直接复用；使用方须在触屏上是定位元素，写法如
   `cn('… pointer-coarse:relative', touchHitClass)`，鼠标设备上不加定位、外观零变化。
4. **验收工具**：`apps/web/e2e/touch-targets.spec.ts`（`playwright.touch-targets.config.ts` 运行）截 390 宽触屏模拟的整页图，
   `TOUCH_HIT_OVERLAY=1` 时另存点击区域叠加图；`apps/web/e2e/touch-hit.ts` 做扩展区相交检查。

## 必须执行的动作

无

## 配置变更

无。不新增、不修改设计 token、模板配置或密钥；同步后自动生效，没有开关。

## 数据库变更

无

## 部署顺序

无

## 验证

同步后按下面两步做视觉核对（不是必须的代码修改，项目可以接受新外观）：

1. 找项目自有代码中用 `className` 压低高度的控件。触屏上它们按 `cn()` 的合并规则仍会变成 44（`h-8` 不会覆盖 `pointer-coarse:h-11`）；
   要保持原高的，在同一处加对应的 `pointer-coarse:` 类（如 `pointer-coarse:h-8`），并视情况加 `touchHitClass` 扩大点击区域：

   ```sh
   grep -rnE '<(Button|Input|Textarea|SelectTrigger)\b[^>]*className=[^>]*\b(h|size|min-h)-[0-9]' apps/web/src plugins packages/ui/src/project --include='*.tsx'
   ```

   已知：product-res 有 7 处 `SelectTrigger className="h-8 …"`（`features/config/config-page.tsx`、`features/category/list-page.tsx`、`report-page.tsx`），
   触屏上会由 32 变为 44，由项目决定是否加 `pointer-coarse:h-8`。xuanxue-saas 的 `Button className="h-11"` / `h-12` 已不低于 44，不受影响。
   `packages/ui/src/project/` 中读 `sizeMap.control` 的项目组件也随之变化，同步时逐个确认。

2. 找间距小于 8 的小按钮组。小号按钮的点击区域扩到 44，相邻控件的可见外框之间不足 8 时扩展区会盖住邻居；
   人工筛出含两个以上小号控件的行，触屏上改 `pointer-coarse:gap-2`：

   ```sh
   grep -rnE 'className="[^"]*\b(gap|gap-x|space-x)-(0|0\.5|1|1\.5|px)\b' apps/web/src plugins --include='*.tsx'
   ```

3. 截图交设计师看（390 宽触屏模拟，浅色与深色；拉高视口截整页，不用 Playwright 的 `fullPage`，它会关掉触屏模拟）：
   - xuanxue-saas：首页、八字或工具页的表单、个人档案页（`features/profiles`）、登录、工作台手机抽屉与账户菜单、对话页（模型选择器与发送按钮）；
   - product-res：配置页（含上述 SelectTrigger）、类目列表与报告页、登录、工作台手机抽屉；它停在 0.7.2，影响推迟到同步至本版本时。

   截图可用 `pnpm --filter @saas/web exec playwright test -c playwright.touch-targets.config.ts`（加 `TOUCH_HIT_OVERLAY=1` 出叠加图），
   项目自有页面按同样的设备参数（`viewport 390×844`、`hasTouch`、`isMobile`）补截；截图写入项目自己的证据库。

## 回滚

回退本版本的 `packages/ui` 组件与页面改动即可；没有数据或配置需要恢复。

## 已知问题

- 紧凑密度的 `<input>` / `<textarea>` 不能用伪元素扩大点击区域，触屏上点击区域为 28；触屏为主的页面不要用 compact 输入框（§4）。
- 扩展区是绝对定位的 `::after`：控件在触屏上必须是定位元素；贴着 `overflow-auto` 容器边缘时会多出滚动范围，容器需留出与扩展量相同的内边距（§4 规则 3）。
- 带标签的 Checkbox 点击区域向左右各伸出约 14，同一行并排的带标签复选框之间至少留 16（`gap-x-4`）。
