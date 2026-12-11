import { Button, Input, Label } from '@saas/ui'
import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { TopbarPageTitle } from '../app-shell/bar.tsx'
import { FormAlert } from '../auth/auth-layout.tsx'
import { sessionEndMessage } from '../auth/session-end.ts'
import { useMountedRef } from '../auth/use-mounted.ts'
import { usePageLocale } from '../i18n/page-locale.ts'
import { HydratedControls } from '../workspace/components.tsx'
import { CONVERSATION_TITLE_LENGTH } from './conversation.ts'
import {
  createConversation,
  type listConversations,
  renameConversation,
  setConversationArchived,
} from './conversations.functions.ts'

type ConversationListPage = Awaited<ReturnType<typeof listConversations>>
type ConversationItem = ConversationListPage['active'][number]

const LIST_ERRORS: Record<string, () => string> = {
  WORKSPACE_READ_ONLY: () => m.conversation_error_workspace_read_only(),
  NOT_FOUND: () => m.conversation_error_not_found(),
}
const listError = (code: string) => LIST_ERRORS[code]?.() ?? m.conversation_error_unknown()

/** 对话列表（tasks.md 3.1）：新建、重命名、归档 / 取消归档；只列出当前用户自己的对话 */
export function ConversationList({ slug, page }: { slug: string; page: ConversationListPage }) {
  const navigate = useNavigate()
  const pageLocale = usePageLocale()
  const mounted = useMountedRef()
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  async function create() {
    setPending(true)
    setError(null)
    try {
      const result = await createConversation({ data: { slug } })
      if (!mounted.current) return
      if (!result.ok) {
        setError(listError(result.error))
        setPending(false)
        return
      }
      await navigate({
        to: '/app/$slug/chat/$conversationId',
        params: { slug, conversationId: result.result.id },
      })
    } catch (err) {
      if (!mounted.current) return
      setError(sessionEndMessage(err, pageLocale) ?? listError(''))
      setPending(false)
    }
  }

  return (
    <HydratedControls>
      <div className="flex items-center justify-between gap-4">
        {/* 侧边栏布局下顶部条的 h1 就是页面标题，顶部布局下这里是页面 h1（设计规范 §6） */}
        <TopbarPageTitle>{m.chat_ui_chats()}</TopbarPageTitle>
        <Button
          className="ml-auto"
          disabled={pending || page.readOnly}
          onClick={() => void create()}
        >
          {m.chat_ui_new_chat()}
        </Button>
      </div>
      <FormAlert message={error} />
      <section className="grid gap-3" aria-label={m.chat_ui_list_label()}>
        {page.active.length === 0 ? <p>{m.chat_ui_list_empty()}</p> : null}
        <ul className="grid gap-2">
          {page.active.map((item) => (
            <ConversationRow
              key={item.id}
              slug={slug}
              item={item}
              readOnly={page.readOnly}
              onError={setError}
            />
          ))}
        </ul>
      </section>
      {page.archived.length > 0 ? (
        <section className="grid gap-3" aria-label={m.chat_ui_archived_label()}>
          <h3 className="font-semibold">{m.chat_ui_archived()}</h3>
          <ul className="grid gap-2">
            {page.archived.map((item) => (
              <ConversationRow
                key={item.id}
                slug={slug}
                item={item}
                readOnly={page.readOnly}
                onError={setError}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </HydratedControls>
  )
}

function ConversationRow({
  slug,
  item,
  readOnly,
  onError,
}: {
  slug: string
  item: ConversationItem
  readOnly: boolean
  onError: (message: string | null) => void
}) {
  const router = useRouter()
  const pageLocale = usePageLocale()
  const mounted = useMountedRef()
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(item.title)
  const [pending, setPending] = useState(false)
  const name = item.title || m.chat_ui_untitled()

  async function run(action: () => Promise<{ ok: true } | { ok: false; error: string }>) {
    setPending(true)
    onError(null)
    try {
      const result = await action()
      if (!mounted.current) return
      if (result.ok) {
        setEditing(false)
        await router.invalidate()
      } else onError(listError(result.error))
    } catch (err) {
      if (!mounted.current) return
      onError(sessionEndMessage(err, pageLocale) ?? listError(''))
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  if (editing)
    return (
      <li>
        <form
          aria-label={m.chat_ui_rename_label({ name })}
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            const next = title.trim()
            if (!next) return
            void run(() =>
              renameConversation({ data: { slug, conversationId: item.id, title: next } }),
            )
          }}
        >
          <p className="grid gap-1">
            <Label htmlFor={`title-${item.id}`}>{m.chat_ui_title_label()}</Label>
            <Input
              id={`title-${item.id}`}
              value={title}
              maxLength={CONVERSATION_TITLE_LENGTH}
              onChange={(event) => setTitle(event.target.value)}
            />
          </p>
          <Button type="submit" disabled={pending || !title.trim()}>
            {m.chat_ui_save()}
          </Button>
          <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
            {m.common_cancel()}
          </Button>
        </form>
      </li>
    )

  return (
    <li className="flex flex-wrap items-center gap-2" aria-label={name}>
      <Link
        to="/app/$slug/chat/$conversationId"
        params={{ slug, conversationId: item.id }}
        className="mr-auto underline"
      >
        {name}
      </Link>
      {item.subjectLabel ? (
        <span
          className="rounded-full border px-2 py-0.5 text-muted-foreground text-caption"
          data-testid="conversation-subject"
        >
          {item.subjectLabel}
        </span>
      ) : null}
      {item.archived ? null : (
        <Button
          variant="outline"
          size="sm"
          disabled={pending || readOnly}
          onClick={() => {
            setTitle(item.title)
            setEditing(true)
          }}
        >
          {m.chat_ui_rename()}
        </Button>
      )}
      <Button
        variant="outline"
        size="sm"
        disabled={pending || readOnly}
        onClick={() =>
          void run(() =>
            setConversationArchived({
              data: { slug, conversationId: item.id, archived: !item.archived },
            }),
          )
        }
      >
        {item.archived ? m.chat_ui_unarchive() : m.chat_ui_archive()}
      </Button>
    </li>
  )
}
