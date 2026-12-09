import { Button, DataTable } from '@saas/ui'
import { createFileRoute, Link } from '@tanstack/react-router'
import { modelKindLabel, pricingModeLabel } from '../../../features/admin/labels.ts'
import {
  adminListPage,
  adminListSearch,
  filtersToSearch,
  offsetOfPage,
} from '../../../features/admin/list.ts'
import { AdminLabelBadge, AdminPage, adminTableLabels } from '../../../features/admin/ui.tsx'
import { getAdminModels } from '../../../features/ai/admin-models.functions.ts'
import { m } from '../../../paraglide-admin/messages.js'

const FILTERS = ['kind', 'order'] as const
// 单元格不换行：手机上靠横滑看全，右缘渐隐提示（设计师 2026-12-09）
const NOWRAP = 'whitespace-nowrap'

export const Route = createFileRoute('/admin/models/')({
  validateSearch: (search: Record<string, unknown>) => adminListSearch(FILTERS)(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminModels({ data: deps }),
  errorComponent: () => <p role="alert">{m.admin_model_data_is_unavailable_please_reload()}</p>,
  component: Models,
})

/** 模型列表：只有表格；新建与编辑各自一页（admin-charts-console 7.1） */
function Models() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <AdminPage
      title={m.admin_ai_models()}
      description={m.admin_disabled_models_are_hidden_from_model_pickers_and()}
      actions={
        <Button asChild>
          <Link to="/admin/models/new">{m.admin_new_model()}</Link>
        </Button>
      }
    >
      <DataTable
        labels={adminTableLabels()}
        label={m.admin_ai_models()}
        rows={data.models}
        getRowId={(row) => row.id}
        columns={[
          {
            id: 'key',
            header: m.admin_key(),
            className: NOWRAP,
            cell: (row) => (
              <Link to="/admin/models/$id" params={{ id: row.id }} className="underline">
                {row.key}
              </Link>
            ),
          },
          {
            id: 'kind',
            header: m.admin_type(),
            className: NOWRAP,
            cell: (row) => <AdminLabelBadge label={modelKindLabel(row.kind)} />,
          },
          {
            id: 'provider',
            header: m.admin_provider(),
            className: NOWRAP,
            cell: (row) => row.provider,
          },
          {
            id: 'pricing',
            header: m.admin_pricing(),
            className: NOWRAP,
            cell: (row) => <AdminLabelBadge label={pricingModeLabel(String(row.pricing.mode))} />,
          },
          { id: 'sort', header: m.admin_sort(), className: NOWRAP, cell: (row) => row.sort },
          {
            id: 'enabled',
            header: m.admin_status(),
            className: NOWRAP,
            cell: (row) => (row.enabled ? m.admin_enabled() : m.admin_disabled()),
          },
        ]}
        page={adminListPage(search.offset, data)}
        filters={[
          {
            id: 'kind',
            label: m.admin_model_type(),
            type: 'select',
            // 「全部」为空值：默认选中，提交时不带 kind（design 决策 8）
            options: [
              { value: '', label: m.admin_all() },
              { value: 'text', label: m.admin_text() },
              { value: 'image', label: m.admin_image() },
              { value: 'video', label: m.admin_video() },
            ],
          },
          {
            id: 'order',
            label: m.admin_order_models(),
            type: 'select',
            // 不选时按排序值升序，占位写明默认规则而不是重复标签
            placeholder: m.admin_order_default(),
            options: [
              { value: 'sort', label: m.admin_sort_ascending() },
              { value: 'sort_desc', label: m.admin_sort_descending() },
              { value: 'key', label: m.admin_key_ascending() },
              { value: 'key_desc', label: m.admin_key_descending() },
            ],
          },
        ]}
        filterValues={{ kind: search.kind, order: search.order }}
        // 点行任意单元格进编辑页；标识链接留给键盘和读屏
        onRowClick={(row) => void navigate({ to: '/admin/models/$id', params: { id: row.id } })}
        onPageChange={(page) =>
          void navigate({ search: { ...search, offset: offsetOfPage(page) } })
        }
        onFiltersChange={(values) => void navigate({ search: filtersToSearch(FILTERS, values) })}
      />
    </AdminPage>
  )
}
