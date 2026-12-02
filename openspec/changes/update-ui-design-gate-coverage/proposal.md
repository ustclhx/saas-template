## Why

设计师 bot 2026-12-02 评审设计规范，指出设计关卡有三处盲区，使用者当天同意全部改进（任务书第 4、5、6 项，B 组）：

- 状态矩阵里空、加载、错误三种状态各只画 1 块（移动 + 浅色），深色异常态和 768–1024 的平板宽度都没有覆盖。
  危险色和淡底在深色下最容易对比度不足；侧边栏、阅读器目录、嵌入式对话恰好在这一段宽度换形态。
- 多语言溢出没有通用约定，只有个别组件写了长词换行；设计稿和验收截图也不要求包含最长的语言。
- 原型副本只有依赖画布运行时的源码，PNG 是可选项。`docs/design-system/prototypes/` 现有 58 个 html、10 个 json、
  0 张图片（2026-12-02 在 main 3c4937ad 重新核对，与任务书一致），验收时实际是拿截图去对源码。

这三项只改文档和技能，不依赖任何设计稿或代码改动，可以先于 A 组合并。

## What Changes

- **状态矩阵补盲区（第 4 项）**：`docs/design-system.md` §8.2 与 `ui-design` 技能第 4 步要求：
  - 空、加载、错误中至少 1 块改画深色（优先错误态）；
  - 页面含按断点换形态的组件时，正常态加 1 块 768 宽；
  - 技能第 6 步的验收截图命令加 768 宽一条。
- **多语言溢出规则（第 5 项）**：设计规范新增 §6.2「多语言溢出」。
  - 默认行为：按钮不换行、不截断，由容器让位或换行排布；表头、徽标、标签页截断，并提示完整文字；标题允许换行。
  - 规定「溢出验收语言」：取项目已启用语言里界面短文案平均显示宽度最大的一种。模板选定 `en`，数据见 design.md。
  - 设计稿与验收截图都要包含溢出验收语言。
- **原型副本留存 PNG（第 6 项）**：§8.2 与技能第 5 步要求确认时保存每块画板的 PNG（与 `.dc.html` 同目录、同名）。
  关卡检查核对同名 PNG。窄画板在整包和逐块导出均无法取得时，以同目录的逐画板未导出记录和原因通过关卡。
  存量副本在改到对应页面时适用本规则。
- 技能守卫测试 `scripts/agent-skills.test.mjs` 增加对应断言；升级说明一篇（PATCH，衍生项目无需动作）。
- 不改产品代码、组件、token 或检查脚本。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `agent-skills`：「页面开发前的设计关卡」的状态矩阵增加深色异常态、768 宽和溢出验收语言；「设计稿副本留存」增加 PNG 和窄画板未导出记录。
- `design-system`：新增「多语言溢出的默认行为」。

## Impact

- 文档：`docs/design-system.md` §6.2（新）与 §8.2；`docs/upgrades/` 新增一篇并更新索引行。
- 技能：`ui-design`、`new-page` 与 `new-static-page`（`.agents/skills` 与 `.claude/skills` 两份字节一致）。
- 测试：`scripts/agent-skills.test.mjs`。
- 衍生项目经 template-sync 采纳。之后新画的设计稿多出深色异常态、768 宽、溢出验收语言和 PNG 几项要求；已有设计稿与索引行不受影响。
  各项目按 design.md 的方法自行选定溢出验收语言，写进 `docs/design/visual-system.md`。
  按现有数据：xuanxue-saas 为 `es`，product-res 只启用 `zh`。
- 与另外三个 change（`add-ui-scale-rules`、`add-ui-state-components`、`add-brand-contrast-check`）没有文件冲突：
  本 change 只占用 `docs/design-system.md` 的 §6.2 与 §8.2，其余章节号已在各自 design 中预留。
