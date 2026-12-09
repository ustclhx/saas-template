import { Badge, Button, Checkbox, cn, Label } from '@saas/ui'
import { useRouter } from '@tanstack/react-router'
import { type FormEvent, useEffect, useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { saveAdminMediaProviders } from './media-providers.functions.ts'
import type { AdminMediaProviderSetting } from './media-providers.ts'
import { isStepUpCancelled } from './step-up/client.ts'
import { useStepUpCall } from './step-up/step-up-provider.tsx'
import { panelClass } from './ui.tsx'

// 运行时设置页的「媒体服务商」分组：多选已登记的服务商，或沿用模板默认（设置值为 null）。
// 未启用 media 插件时不渲染；每个服务商只显示是否已配置密钥。

const kindLabel = { image: () => m.admin_image(), video: () => m.admin_video() } as const

export function MediaProvidersForm({ setting }: { setting: AdminMediaProviderSetting | null }) {
  const router = useRouter()
  const [useDefault, setUseDefault] = useState(setting?.value === null)
  const [selected, setSelected] = useState<readonly string[]>(
    setting?.value ?? setting?.defaults ?? [],
  )
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => setHydrated(true), [])
  // 保存后 loader 重新取数，表单跟随最新的已保存值
  useEffect(() => {
    setUseDefault(setting?.value === null)
    setSelected(setting?.value ?? setting?.defaults ?? [])
  }, [setting])
  const save = useStepUpCall(saveAdminMediaProviders, { action: m.admin_media_providers() })
  if (!setting) return null

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setMessage('')
    try {
      const result = await save({ data: { providers: useDefault ? null : [...selected] } })
      if (isStepUpCancelled(result)) return
      setMessage(
        result.ok
          ? m.admin_saved_changes_apply_within_about_60_seconds()
          : m.admin_feature_models_cache_failed(),
      )
      await router.invalidate()
    } catch {
      setMessage(m.admin_media_providers_save_failed())
    } finally {
      setBusy(false)
    }
  }

  const toggle = (id: string, checked: boolean) =>
    setSelected((current) =>
      checked
        ? [...current.filter((item) => item !== id), id]
        : current.filter((item) => item !== id),
    )
  const disabled = !hydrated || busy
  const shown = useDefault ? setting.defaults : selected
  return (
    <form onSubmit={submit} aria-labelledby="media-providers-title" className="grid min-w-0 gap-3">
      <section className={cn(panelClass(), 'gap-3')}>
        <div className="grid gap-1">
          <h2 id="media-providers-title" className="font-semibold">
            {m.admin_media_providers()}
          </h2>
          <p className="text-muted-foreground text-body">{m.admin_media_providers_description()}</p>
        </div>
        {setting.fallback && (
          <p className="text-body text-warning">{m.admin_media_providers_fallback()}</p>
        )}
        <Label htmlFor="media-providers-default" className="font-normal text-body leading-normal">
          <Checkbox
            id="media-providers-default"
            checked={useDefault}
            disabled={disabled}
            onCheckedChange={(checked) => {
              // 取消沿用时以模板默认列表为起点，便于在其基础上增减
              if (!checked) setSelected(setting.defaults)
              setUseDefault(checked)
            }}
          />
          {m.admin_media_providers_use_default({ providers: setting.defaults.join(', ') })}
        </Label>
        <fieldset
          aria-label={m.admin_media_providers()}
          disabled={disabled || useDefault}
          className="grid min-w-0"
        >
          {setting.providers.map((provider, index) => {
            const id = `media-provider-${provider.id}`
            return (
              <div
                key={provider.id}
                className={cn(
                  'flex min-w-0 flex-wrap items-center justify-between gap-2 py-2',
                  index > 0 && 'border-t',
                )}
              >
                <Label htmlFor={id} className="font-normal text-body leading-normal">
                  <Checkbox
                    id={id}
                    checked={shown.includes(provider.id)}
                    onCheckedChange={(checked) => toggle(provider.id, checked)}
                  />
                  <span className="font-mono">{provider.id}</span>
                  <span className="text-muted-foreground text-caption">
                    {provider.kinds.map((kind) => kindLabel[kind]()).join(' · ')}
                  </span>
                </Label>
                <Badge color={provider.configured ? 'green' : 'gray'} size="compact">
                  {provider.configured ? m.admin_configured() : m.admin_not_configured()}
                </Badge>
              </div>
            )
          })}
        </fieldset>
      </section>
      <div className="flex flex-col-reverse gap-3 md:flex-row md:items-center md:justify-end">
        <span className="text-muted-foreground text-caption">
          {m.admin_media_providers_mcp_hint()}
        </span>
        <Button type="submit" disabled={disabled} className="md:w-fit">
          {m.admin_media_providers_save()}
        </Button>
      </div>
      {message && (
        <p role="status" className="text-body">
          {message}
        </p>
      )}
    </form>
  )
}
