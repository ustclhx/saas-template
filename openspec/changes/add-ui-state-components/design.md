## Context

- 组件包的约定（`packages/ui/UPSTREAM.md` 统一适配规则）：
  - 文案不带英文默认值，由类型强制调用方传入；
  - 颜色与尺寸只用 token 工具类；
  - 动效遵循 `motion-reduce:` 或 `MotionConfig`；
  - 新组件登记文件清单与多语言文案表，并运行 `pnpm ui:lock`。
- 现有可参考的实现：
  - `ReaderEmpty`（标题、说明、操作）与 `ReaderError`；
  - `features/shared/bone.tsx`：`animate-pulse rounded-md bg-active`，没有减少动态效果的处理；
  - `plugins/agents/src/web/list-states.tsx`：`role="status"` 的骨架与 `role="alert"` 的错误行，带重试；
  - `CreditEstimate` 中的占位。
- 首页包体积由 `check-home-bundle` 拦截。主入口新增导出必须可摇树，不能把新组件带进营销首屏。

## Goals / Non-Goals

**Goals:**

- 三个组件覆盖整页、卡片内、表格内三种场景，在 390 宽、浅色与深色下正确，在减少动态效果时骨架屏不闪动。
- 规范写明空状态的结构与各状态的用法，新页面直接套用。

**Non-Goals:**

- 不替换存量页面中的自写实现，也不改 `ReaderEmpty`、`ReaderError` 与 `DataTable` 的内置空态。
- 不做插画。图标只用组件包已有的图标集。
- 不新增 token。设计稿若需要新 token，该部分按 token 新增处理，由使用者确认。

## Decisions

### 1. 接口（外观以 D5 为准，接口在设计稿确认后可微调，不改变以下原则）

| 组件 | 属性 | 行为 |
|---|---|---|
| `EmptyState` | `title`（一句话，必填）、`description?`、`icon?`、`action?`（一个主操作节点）、`size?: 'page' \| 'inline'` | 结构固定为图标、一句话、一个主操作，最多一个操作。需要次要链接时放在 `description` 中 |
| `Skeleton` | `className`（尺寸由调用方用 token 工具类决定）、`shape?: 'line' \| 'block' \| 'circle'` | 纯装饰，`aria-hidden` |
| `SkeletonGroup` | `label`（必填，读屏用）、`children` | 外层容器带 `role="status"`，把 `label` 作为可读名称；不带 `aria-busy`，也不另放与 `label` 相同的 sr-only 文字（见下文） |
| `ErrorState` | `title`、`description?`、`retry?: { label: string; onRetry: () => void; busy?: boolean }`、`size?: 'page' \| 'inline'`、`announce?: boolean` | 重试按钮只在传入 `retry` 时出现，`busy` 时按钮忙碌。`announce` 为 true（交互后才出现的错误）时用 `role="alert"`；页面加载时就显示的错误不播报 |

- 文案全部必填，没有默认值，与 `DialogContent` 的 `closeLabel` 同样处理。
- `SkeletonGroup` 不带 `aria-busy`（实现阶段评审修订，2026-12-02）：组件在加载完成时即卸载，`aria-busy` 一直为 true 没有意义，
  部分读屏还会等 busy 结束才播报 live region，结果一次也不播报。sr-only 文字与 `aria-label` 相同时有的读屏会读两遍，也不放。
  调用方若要标记「这块区域在加载」，把 `aria-busy` 放在被加载的区域（最终内容的容器）上，而不是骨架容器上。
- 标题层级默认 `page` 为 h2、`inline` 为 h3，可用可选属性 `headingLevel` 指定（实现阶段评审增加，字号仍随 `size`）。
- `Skeleton` 用 `motion-safe:animate-pulse`：系统开启减少动态效果时为静止底色，不闪动。底色沿用 `bg-active`，最终以 D5 为准。
- 三个组件放在 `src/components/page-states.tsx`，从主入口具名导出。不进入 `@saas/ui/chat` 等子路径。

### 2. 规范 §6.4「页面状态」

- **空**：用 `EmptyState`，写明为什么空、下一步做什么。首次使用的空与筛选后无结果的空分开写；后者的操作是「清除筛选」。
- **加载**：首屏数据用 `SkeletonGroup` 按最终布局摆放骨架，不用整页转圈。操作中的等待用按钮的忙碌态。
- **错误**：整页或区块级读取失败用 `ErrorState`，带重试；表单提交错误继续用 `FieldErrors` 与 Toast。
  公开页面的数据读取失败按现有规则降级，不显示错误块。
- §6 末尾「每个页面都要设计并实现四种状态」一段改为引用 §6.4。

### 3. 存量替换候选（另排，不在本 change）

`features/shared/bone.tsx`（定价页与账单页共用）、`features/ai/chat-page-skeleton.tsx`、`features/notifications/bell.tsx`、
`plugins/agents/src/web/{chat-skeleton,list-states}.tsx`、`plugins/admin-mcp/src/web/confirmations-skeleton.tsx`、
`plugins/studio/src/web/admin-studio-skeleton.tsx` 等。替换时视觉以各页面已确认的设计稿为准；若与 D5 不一致，由设计师判断。

## Risks / Trade-offs

- [主入口新增导出让首页包变大] → 组件不依赖 motion 与重型图标表；任务 2.4 运行 `check-home-bundle` 确认营销首页的 JS 不增长。
- [D5 确认前接口就被页面使用] → 第 2 组整体依赖 D5，D5 确认前不合并组件代码。
- [衍生项目已有同名项目组件] → 模板组件经 `@saas/ui` 导入，项目组件经 `@saas/ui/project` 导入，不会冲突。项目可以按 §9 的回流惯例删掉自己的副本。

## Migration Plan

一个 PR，随下一个 PATCH 发布，衍生项目无需动作。回滚：删除组件与导出。

## 章节占用

只改 `docs/design-system.md` 的 §4（新增小节）、§6 末段与 §6.4（新），与另外三个 change 不重叠。
