# 多站统计样张导图记录

## 2026-12-13 模板后台概况

新增 11 张，重导 4 张正常态。共 15 对 `AdminOverview*.html` 与同名 PNG，同目录组内其他 12 张图沿用首版。本轮仅检查模板概况，均为静态示例数据。

复用本机 Ego Lite，独立空间 553，加载本地文件，导出原尺寸 1× PNG。390 和 768 使用触屏模式，1440 使用鼠标模式。字体加载完后按内容拉高视口，再检查页面宽高和关键控件的内部宽度。最终每张均满足 `scrollWidth === innerWidth`、`scrollHeight === innerHeight`，且两组分段按钮无裁切。已关闭空间。

| 画板 | PNG 尺寸 | 页面实宽 | 语言 | 主题 |
|---|---:|---:|---|---|
| AdminOverviewDesktopLight | 1440 × 1224 | 1440 | zh | light |
| AdminOverviewDesktopDark | 1440 × 1224 | 1440 | zh | dark |
| AdminOverviewMobileLightEn | 390 × 2548 | 390 | en | light |
| AdminOverviewMobileDark | 390 × 2508 | 390 | zh | dark |
| AdminOverviewDesktopDarkError | 1440 × 900 | 1440 | zh | dark |
| AdminOverviewMobileLightEmpty | 390 × 844 | 390 | zh | light |
| AdminOverviewMobileLightLoading | 390 × 2356 | 390 | zh | light |
| AdminOverviewMobileLightError | 390 × 844 | 390 | zh | light |
| AdminOverviewTabletLight | 768 × 2398 | 768 | zh | light |
| AdminOverviewMobileLightSitePending | 390 × 844 | 390 | zh | light |
| AdminOverviewDesktopDarkSitePendingEn | 1440 × 900 | 1440 | en | dark |
| AdminOverviewDesktopLightAllPartial | 1440 × 1292 | 1440 | zh | light |
| AdminOverviewMobileLightAllPartialEn | 390 × 2616 | 390 | en | light |
| AdminOverviewMobileLightAllPending | 390 × 844 | 390 | zh | light |
| AdminOverviewMobileLightAllPendingEn | 390 × 844 | 390 | en | light |

另用动态样张入口交叉检查 7 种状态 × 3 个宽度 × 2 种语言 × 2 个主题，共 84 组。核对页面宽度、站点选中项、指标显隐、汇总提示条、错误重试及骨架，全部符合预期。

首轮发现 390 手机页多出一段顶栏高度，已从正文最小高度扣除 48px。英文待处理卡片对齐同排高度，平板历史说明平衡换行。设计师复看了最终 15 张缩览图，新状态另看过首轮原尺寸图。页面行为和实际返回数据留待实现验收。

## 2026-12-12 首版记录

- 样张文件：本目录下 16 块独立画板 `<画板>.html`（共用 [`styles.css`](./styles.css)，原合并入口 `mock/index.html` 已按画板拆分移除），清单见 [`SPEC.md`](./SPEC.md) §4.1
- 输出目录：本目录（16 张同名 `<画板>.png`，与对应 `<画板>.html` 同目录、同名）
- 渲染方式：使用本机已在运行的 Ego Lite 新建独立 Agent Space（`render-multisite-stats-1212`，编号 538）加载本地 `file://` 样张，逐块按精确视口宽度与内容整高拉高视口截图，全程不访问外部网站、不触碰登录态，完成后已调用 `finish({ keep: [] })` 关闭 Space。
- 溢出校验：全部 16 块样张（含 6 块 390px 手机画板，其中 1 块为英文移动版 [`AdminOverviewMobileLightEn.png`](./AdminOverviewMobileLightEn.png)）实测 `scrollWidth === innerWidth`，零横向溢出。
- 人工自检：设计师已逐张核对全部 16 张 PNG；首轮发现手机 2 列 KPI 卡「付费转化」走势线略贴右缘及中文版误写 `-0.3 pts`，已改为与 `KpiGrid` 一致的纵向折行样式与 `-0.3 个点` 并重渲复核通过。
