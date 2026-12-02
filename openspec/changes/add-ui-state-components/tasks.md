## 0. 分组、依赖与并行

- 第 1 组是设计稿 D5，由设计师出稿并确认，**现在就可以开始**。它不依赖新字号角色，可与 `add-ui-scale-rules` 的 D1 至 D4 并行出稿。
- 第 2 组依赖 D5 确认，一个 worker、一个 PR。只改 `packages/ui`、预览页、`docs/design-system.md` §4 与 §6.4，以及 `UPSTREAM.md`，
  与其余三个 change 没有文件冲突。`components.lock.json` 冲突时按并行计划 §3 第 8 条重新生成。

## 1. 设计稿

- [x] 1.1 D5：`EmptyState`、`Skeleton` / `SkeletonGroup`、`ErrorState` 的外观。
  每个组件都要覆盖整页、卡片内、表格内三种场景，390 宽，浅色与深色；骨架屏在减少动态效果下的样子单独一块。只用现有 token 与组件。
  保存副本与 PNG，登记原型索引。由设计师确认；若提出新 token，该部分改由使用者确认。〔设计师；现在〕
  完成：设计师出稿并确认，2026-12-02，副本见 page-states/。

## 2. 组件、预览与文档（一个 PR，依赖 1.1）

- [x] 2.1 新建 `packages/ui/src/components/page-states.tsx`，按 design 决策 1 与 D5 实现三个组件（含 `SkeletonGroup`），从 `src/index.ts` 导出。运行 `pnpm ui:lock`。
  验证：`pnpm --filter @saas/ui typecheck` 通过；缺少文案属性时类型报错。〔D5〕
  完成：接口与规划一致，未增减属性；只用现有 token，未改 Button。
- [x] 2.2 `packages/ui/test/page-states.test.tsx`：
  - 空状态最多一个操作；
  - 不传重试时不渲染按钮，传入时调用一次，`busy` 时禁用；
  - `announce` 控制 `role="alert"`；
  - 骨架 `aria-hidden`，`SkeletonGroup` 带 `role="status"` 与可读名称；
  - 减少动态效果下骨架没有动画类生效（参照现有 `*.reduced-motion.test.tsx`）；
  - SSR 渲染不报错。

  验证：`pnpm --filter @saas/ui test` 通过。〔2.1〕完成：9 个用例，缺文案用 `@ts-expect-error` 断言。
- [x] 2.3 `/dev/ui` 增加「页面状态」一节：三种场景，文案写在 `messages/<locale>/ui-preview.json`。
  验证：390 宽与桌面宽、浅色与深色、减少动态效果下截图，与 D5 副本对照，证据写入 `EVIDENCE_DIR`，由设计师评审。〔2.1〕
  完成：`/dev/ui#page-states`；四套截图与实测取值在 `saas-template-evidence:add-ui-state-components/2.3-preview-2026-12-02/`，待设计师看图评审。
- [x] 2.4 文档：
  - `docs/design-system.md` §4 增加三个组件的用法；
  - 新增 §6.4「页面状态」（决策 2），§6 末段改为引用 §6.4；
  - `packages/ui/UPSTREAM.md` 的文件清单与「必须传入的多语言文案」表各加一行。

  验证：`pnpm check`、`pnpm typecheck`、`pnpm test` 通过；`pnpm build` 后营销首页 JS 体积不增长（check-home-bundle）。〔2.1〕
  完成：check / typecheck / test / build 通过；首页闭包 48 个脚本内容不变（gzip 差 4 B 来自分包文件名哈希）。

## 3. 发布（协调者，合并后，不提前勾选）

- [ ] 3.1 main 的 Deploy staging 成功后，随下一个 PATCH 打 tag。升级说明写明新组件可用、存量替换候选（design 决策 3）另排
- [ ] 3.2 归档本 change，规格同步到主 specs
