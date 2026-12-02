## Why

设计规范 §6 要求每个页面都做正常、空、加载、错误四种状态，但 `@saas/ui` 主入口没有通用的空状态、骨架屏与错误块，
只有阅读器自带的 `ReaderEmpty` 与 `ReaderError`。各页面各写各的：

- 2026-12-02 在 main 3c4937ad 核对，`apps/web/src`、`plugins/`、`packages/ui/src` 中有 13 个文件各自用 `animate-pulse` 拼骨架；
- `features/shared/bone.tsx` 的 `Bone`、`plugins/agents/src/web/list-states.tsx` 的列表加载与错误态、各插件的 `*-skeleton.tsx` 写法互不相同；
- 减少动态效果的处理，有的做了，有的没做。

设计师 bot 提出第 3 项，使用者 2026-12-02 同意。

## What Changes

- `packages/ui` 新增三个组件，从主入口导出：
  - `EmptyState`：图标、一句话、一个可选主操作；
  - `Skeleton`：骨架块与常用组合；减少动态效果时不闪动；
  - `ErrorState`：说明加可选重试。
- 文案全部由调用方传入，没有英文默认值。外观以设计稿 D5 为准，由设计师确认（只用现有 token 的新组件）。
- 设计规范：
  - §4 增加三个组件的用法；
  - 新增 §6.4「页面状态」，规定空状态的结构（图标、一句话、一个主操作）、何时用骨架屏、错误块何时带重试，§6 的四态要求改为引用它。
- `/dev/ui` 增加一节；`packages/ui/UPSTREAM.md` 的文件清单与「必须传入的多语言文案」表各登记一行；`components.lock.json` 重新生成。
- 存量页面的替换不在本 change 中，另行安排（候选清单见 design.md）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `design-system`：新增「页面状态组件」。

## Impact

- 代码：
  - `packages/ui/src/components/` 新增组件文件，`src/index.ts` 导出，`packages/ui/test` 新增测试，`components.lock.json`；
  - `apps/web/src/features/ui-preview/` 与 `messages/*/ui-preview.json`。
- 文档：`docs/design-system.md` §4 与 §6.4（新）、`packages/ui/UPSTREAM.md`。
- 衍生项目：同步后多出三个可用组件，组件指纹随模板更新，无需动作（PATCH）。
  xuanxue-saas 若已在 `packages/ui/src/project/` 中有同名组件，从项目入口导出时不冲突，因为两者经不同入口导入。
- 依赖设计稿 D5（清单见 `add-ui-scale-rules` design.md「设计稿清单」），不依赖新字号角色，可与其余三个 change 并行。
