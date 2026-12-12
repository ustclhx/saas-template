// 图表组件（本包 charts 子路径）：后台概况与总控台共用的图表组件（openspec admin-charts-console design 决策 7）。
// 只依赖 React，不用 Tailwind 类名与第三方图表库；样式在 charts.css（导出为 charts.css 子路径）。
// 本目录自成一体（不导入目录外的模块），总控台按 scripts/sync-charts.mjs 原样复制。
export {
  ChartCard,
  type ChartPoint,
  type ChartProps,
  type ChartSeries,
  DualLineChart,
  type HeadingLevel,
  StackedBarChart,
  seriesTone,
} from './chart.tsx'
export { FunnelCard, type FunnelCardProps, type FunnelStep } from './funnel.tsx'
export { KpiCard, type KpiCardProps, KpiGrid, type KpiGridProps, Sparkline } from './kpi.tsx'
export {
  type PendingItem,
  type PendingLinkProps,
  PendingStrip,
  type PendingStripProps,
} from './pending.tsx'
export { type RangeOption, RangeTabs, type RangeTabsProps } from './range-tabs.tsx'
export {
  type RetentionRow,
  RetentionTable,
  type RetentionTableProps,
  retentionStep,
} from './retention.tsx'
export {
  bucketByWeek,
  type Delta,
  type DeltaDirection,
  type FormatDeltaOptions,
  formatDelta,
  isoWeekStart,
  niceMax,
  type WeekBucket,
} from './scale.ts'
