import { Button, DataTable } from '@saas/ui'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  adminListPage,
  adminListSearch,
  filtersToSearch,
  offsetOfPage,
} from '../../../features/admin/list.ts'
import { AdminPage, adminTableLabels } from '../../../features/admin/ui.tsx'
import { getAdminModels } from '../../../features/ai/admin-models.functions.ts'
import { m } from '../../../paraglide-admin/messages.js'

const FILTERS = ['kind', 'order'] as const

export const Route = createFileRoute('/admin/models/')({
  validateSearch: (search: Record<string, unknown>) => adminListSearch(FILTERS)(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminModels({ data: deps }),
  errorComponent: () => <p role="alert">{m.admin_model_data_is_unavailable_please_reload()}</p>,
  component: Models,
})

type Kind = Awaited<ReturnType<typeof getAdminModels>>['models'][number]['kind']

const kindLabel = (kind: Kind) =>
  kind === 'text' ? m.admin_text() : kind === 'image' ? m.admin_image() : m.admin_video()

const modeLabel = (mode: unknown) =>
  mode === 'per_call'
    ? m.admin_per_call()
    : mode === 'token'
      ? m.admin_per_token()
      : mode === 'per_unit'
        ? m.admin_per_unit()
        : String(mode)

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
            cell: (row) => (
              <Link to="/admin/models/$id" params={{ id: row.id }} className="underline">
                {row.key}
              </Link>
            ),
          },
          { id: 'kind', header: m.admin_type(), cell: (row) => kindLabel(row.kind) },
          { id: 'provider', header: m.admin_provider(), cell: (row) => row.provider },
          { id: 'pricing', header: m.admin_pricing(), cell: (row) => modeLabel(row.pricing.mode) },
          { id: 'sort', header: m.admin_sort(), cell: (row) => row.sort },
          {
            id: 'enabled',
            header: m.admin_status(),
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
            options: [
              { value: 'sort', label: m.admin_sort_ascending() },
              { value: 'sort_desc', label: m.admin_sort_descending() },
              { value: 'key', label: m.admin_key_ascending() },
              { value: 'key_desc', label: m.admin_key_descending() },
            ],
          },
        ]}
        filterValues={{ kind: search.kind, order: search.order }}
        onPageChange={(page) =>
          void navigate({ search: { ...search, offset: offsetOfPage(page) } })
        }
        onFiltersChange={(values) => void navigate({ search: filtersToSearch(FILTERS, values) })}
      />
    </AdminPage>
  )
}
