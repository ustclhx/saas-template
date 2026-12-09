import { Button, Checkbox, Input, Label } from '@saas/ui'
import { type FormEvent, useEffect, useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { getOperationsSettings, saveOperationsSettings } from './settings-operations.functions.ts'
import { isStepUpCancelled } from './step-up/client.ts'
import { useStepUpCall } from './step-up/step-up-provider.tsx'
import { Field, panelClass } from './ui.tsx'

export function OperationsSettingsForm() {
  const [saved, setSaved] = useState<Awaited<ReturnType<typeof getOperationsSettings>>>()
  const [token, setToken] = useState('')
  const [chatId, setChatId] = useState('')
  const [webhook, setWebhook] = useState('')
  const [clearToken, setClearToken] = useState(false)
  const [clearWebhook, setClearWebhook] = useState(false)
  const [httpsUrl, setHttpsUrl] = useState('')
  const [httpsKey, setHttpsKey] = useState('')
  const [clearHttps, setClearHttps] = useState(false)
  const [clearHttpsKey, setClearHttpsKey] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    void getOperationsSettings()
      .then((value) => {
        setSaved(value)
        setChatId(value.telegramChatId)
      })
      .catch(() => setMessage(m.admin_operations_settings_unavailable()))
  }, [])
  // 运营通知令牌等全部为密钥类设置：敏感操作，未重新验证时当场弹窗，填写的令牌保留
  const save = useStepUpCall(saveOperationsSettings, { action: m.admin_operations_notifications() })
  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      const result = await save({
        data: {
          telegramChatId: chatId,
          ...(clearToken ? { telegramBotToken: null } : token ? { telegramBotToken: token } : {}),
          ...(clearWebhook
            ? { discordWebhookUrl: null }
            : webhook
              ? { discordWebhookUrl: webhook }
              : {}),
          ...(clearHttps
            ? { webhookUrl: null, webhookSecret: null }
            : {
                ...(httpsUrl ? { webhookUrl: httpsUrl } : {}),
                ...(clearHttpsKey
                  ? { webhookSecret: null }
                  : httpsKey
                    ? { webhookSecret: httpsKey }
                    : {}),
              }),
        },
      })
      if (isStepUpCancelled(result)) return
      setToken('')
      setWebhook('')
      setClearToken(false)
      setClearWebhook(false)
      setHttpsUrl('')
      setHttpsKey('')
      setClearHttps(false)
      setClearHttpsKey(false)
      setSaved(await getOperationsSettings())
      setMessage(m.admin_operations_settings_saved())
    } catch {
      setMessage(m.admin_save_failed_check_channel_configuration_and_retry())
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      onSubmit={submit}
      aria-label={m.admin_operations_notifications()}
      className={panelClass()}
    >
      <h3 className="font-semibold text-title">{m.admin_operations_notifications()}</h3>
      <fieldset disabled={!saved || busy} className="grid min-w-0 gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-3">
            <p className="text-body">
              {m.admin_telegram_bot()}{' '}
              {saved?.telegramConfigured ? m.admin_configured() : m.admin_not_configured()}
            </p>
            <Field label={m.admin_telegram_bot_token()} htmlFor="telegram-token">
              <Input
                id="telegram-token"
                type="password"
                autoComplete="new-password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
            </Field>
            <Label htmlFor="clear-telegram-token" className="font-normal text-body leading-normal">
              <Checkbox
                id="clear-telegram-token"
                checked={clearToken}
                onCheckedChange={setClearToken}
              />
              {m.admin_clear_telegram_token()}
            </Label>
            <Field label={m.admin_telegram_chat_id()} htmlFor="telegram-chat">
              <Input
                id="telegram-chat"
                value={chatId}
                onChange={(event) => setChatId(event.target.value)}
              />
            </Field>
          </div>
          <div className="grid content-start gap-3">
            <p className="text-body">
              {m.admin_discord_webhook()}{' '}
              {saved?.discordConfigured ? m.admin_configured() : m.admin_not_configured()}
            </p>
            <Field label={m.admin_discord_webhook_url()} htmlFor="discord-webhook">
              <Input
                id="discord-webhook"
                type="password"
                autoComplete="new-password"
                value={webhook}
                onChange={(event) => setWebhook(event.target.value)}
              />
            </Field>
            <Label htmlFor="clear-discord-webhook" className="font-normal text-body leading-normal">
              <Checkbox
                id="clear-discord-webhook"
                checked={clearWebhook}
                onCheckedChange={setClearWebhook}
              />
              {m.admin_clear_discord_webhook()}
            </Label>
          </div>
          <div className="grid content-start gap-3">
            <p className="text-body">
              {m.admin_https_webhook()}{' '}
              {saved?.webhookUrlConfigured
                ? m.admin_configured()
                : saved?.webhookSecretConfigured
                  ? m.admin_https_webhook_needs_url()
                  : m.admin_not_configured()}
            </p>
            <Field label={m.admin_https_webhook_url()} htmlFor="https-webhook-url">
              <Input
                id="https-webhook-url"
                type="password"
                autoComplete="new-password"
                value={httpsUrl}
                onChange={(event) => setHttpsUrl(event.target.value)}
              />
            </Field>
            <Field
              label={m.admin_https_webhook_key()}
              htmlFor="https-webhook-key"
              description={m.admin_https_webhook_key_hint()}
            >
              <Input
                id="https-webhook-key"
                type="password"
                autoComplete="new-password"
                value={httpsKey}
                onChange={(event) => setHttpsKey(event.target.value)}
              />
            </Field>
            <Label htmlFor="clear-https-webhook" className="font-normal text-body leading-normal">
              <Checkbox
                id="clear-https-webhook"
                checked={clearHttps}
                onCheckedChange={setClearHttps}
              />
              {m.admin_clear_https_webhook()}
            </Label>
            <Label
              htmlFor="clear-https-webhook-key"
              className="font-normal text-body leading-normal"
            >
              <Checkbox
                id="clear-https-webhook-key"
                checked={clearHttpsKey}
                onCheckedChange={setClearHttpsKey}
              />
              {m.admin_clear_https_webhook_key()}
            </Label>
          </div>
        </div>
        <p className="text-muted-foreground text-body">
          {m.admin_leave_secret_inputs_empty_to_keep_configured_values()}
        </p>
        <Button type="submit" className="w-fit">
          {m.admin_save_operations_notifications()}
        </Button>
      </fieldset>
      {message && (
        <p role="status" className="text-body">
          {message}
        </p>
      )}
    </form>
  )
}
