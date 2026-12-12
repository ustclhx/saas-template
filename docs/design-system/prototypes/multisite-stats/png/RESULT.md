# 事项 262 多站统计样张导图记录（2026-12-12）

- 样张入口：`designs/multisite-stats/mock/index.html`（配合 `styles.css`）
- 输出目录：`designs/multisite-stats/png/`
- 渲染方式：使用本机已在运行的 Ego Lite 新建独立 Agent Space（`render-multisite-stats-1212`，编号 538）加载本地 `file://` 样张，逐块按精确视口宽度与内容整高拉高视口截图，全程不访问外部网站、不触碰登录态，完成后已调用 `finish({ keep: [] })` 关闭 Space。
- 溢出校验：全部 16 块样张（含 7 块 390px 手机与英文移动版 `AdminOverviewMobileLightEn.png`）实测 `scrollWidth === innerWidth`，零横向溢出。
- 人工自检：设计师已逐张核对全部 16 张 PNG；首轮发现手机 2 列 KPI 卡「付费转化」走势线略贴右缘及中文版误写 `-0.3 pts`，已改为与 `KpiGrid` 一致的纵向折行样式与 `-0.3 个点` 并重渲复核通过。
