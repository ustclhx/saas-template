# 事项 262 多站统计样张导图记录（2026-12-12）

- 样张文件：本目录下 16 块独立画板 `<画板>.html`（共用 [`styles.css`](./styles.css)，原合并入口 `mock/index.html` 已按画板拆分移除），清单见 [`SPEC.md`](./SPEC.md) §4.1
- 输出目录：本目录（16 张同名 `<画板>.png`，与对应 `<画板>.html` 同目录、同名）
- 渲染方式：使用本机已在运行的 Ego Lite 新建独立 Agent Space（`render-multisite-stats-1212`，编号 538）加载本地 `file://` 样张，逐块按精确视口宽度与内容整高拉高视口截图，全程不访问外部网站、不触碰登录态，完成后已调用 `finish({ keep: [] })` 关闭 Space。
- 溢出校验：全部 16 块样张（含 6 块 390px 手机画板，其中 1 块为英文移动版 [`AdminOverviewMobileLightEn.png`](./AdminOverviewMobileLightEn.png)）实测 `scrollWidth === innerWidth`，零横向溢出。
- 人工自检：设计师已逐张核对全部 16 张 PNG；首轮发现手机 2 列 KPI 卡「付费转化」走势线略贴右缘及中文版误写 `-0.3 pts`，已改为与 `KpiGrid` 一致的纵向折行样式与 `-0.3 个点` 并重渲复核通过。
