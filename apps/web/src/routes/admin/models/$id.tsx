import { createFileRoute } from '@tanstack/react-router'
import { AdminPage, EmptyState } from '../../../features/admin/ui.tsx'
import { BackToModels, ModelEditor, toDraft } from '../../../features/ai/admin-model-editor.tsx'
import { getAdminModelForm } from '../../../features/ai/admin-models.functions.ts'
import { m } from '../../../paraglide-admin/messages.js'

export const Route = createFileRoute('/admin/models/$id')({
  loader: ({ params }) => getAdminModelForm({ data: { id: params.id } }),
  errorComponent: () => <p role="alert">{m.admin_model_data_is_unavailable_please_reload()}</p>,
  // 不存在或非 UUID 的模型 id：404，沿用后台页框与空态
  notFoundComponent: ModelNotFound,
  component: EditModel,
})

function ModelNotFound() {
  return (
    <AdminPage title={m.admin_ai_models()} actions={<BackToModels />}>
      <EmptyState>{m.admin_model_not_found()}</EmptyState>
    </AdminPage>
  )
}

function EditModel() {
  const { model, defaults, mediaProviders, fallbackOptions } = Route.useLoaderData()
  const navigate = Route.useNavigate()
  // loader 只在 id 存在时返回，model 为 null 已在服务端转为 404
  if (!model) return <ModelNotFound />
  return (
    <AdminPage
      title={
        <>
          {m.admin_model_title({ key: model.key })}
          {!model.enabled && m.admin_disabled_suffix()}
        </>
      }
      actions={<BackToModels />}
    >
      <ModelEditor
        // 复制后跳到副本的编辑页：同一路由换参数，按 id 重建表单状态
        key={model.id}
        model={model}
        initial={toDraft(model)}
        defaults={defaults}
        mediaProviders={mediaProviders}
        fallbackOptions={fallbackOptions}
        onSaved={() => navigate({ to: '/admin/models', search: { offset: 0 } })}
        onCopied={(id) => navigate({ to: '/admin/models/$id', params: { id } })}
      />
    </AdminPage>
  )
}
