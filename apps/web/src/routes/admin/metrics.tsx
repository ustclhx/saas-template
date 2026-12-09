import { createFileRoute, redirect } from '@tanstack/react-router'

// 旧的指标页并入后台概况（openspec admin-charts-console 4.2）：旧链接与书签跳到 /admin；
// 超额按模型的分布在概况「积分用掉」的说明里。
export const Route = createFileRoute('/admin/metrics')({
  beforeLoad: () => {
    throw redirect({ to: '/admin', replace: true })
  },
})
