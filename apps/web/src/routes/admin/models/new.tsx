import { createFileRoute } from '@tanstack/react-router'
import { AdminPage } from '../../../features/admin/ui.tsx'
import { BackToModels, ModelEditor, newDraft } from '../../../features/ai/admin-model-editor.tsx'
import { getAdminModelForm } from '../../../features/ai/admin-models.functions.ts'
import { m } from '../../../paraglide-admin/messages.js'

export const Route = createFileRoute('/admin/models/new')({
  loader: () => getAdminModelForm({ data: {} }),
  errorComponent: () => <p role="alert">{m.admin_model_data_is_unavailable_please_reload()}</p>,
  component: NewModel,
})

function NewModel() {
  const { defaults, mediaProviders, fallbackOptions } = Route.useLoaderData()
  const navigate = Route.useNavigate()
  return (
    <AdminPage title={m.admin_new_model()} actions={<BackToModels />}>
      <ModelEditor
        initial={newDraft(defaults)}
        defaults={defaults}
        mediaProviders={mediaProviders}
        fallbackOptions={fallbackOptions}
        onSaved={() => navigate({ to: '/admin/models', search: { offset: 0 } })}
      />
    </AdminPage>
  )
}
