import { Button } from '@saas/ui'
import { useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { EXPORT_TRUNCATED_HEADER } from './list.ts'

/**
 * 列表工具条的「导出表格」（admin-charts-console 决策 8）：按当前搜索、状态与排序下载 CSV。
 * 用 fetch 而不是直接链接：要读响应头，超过上限被截断时在按钮旁提示。
 */
export function AdminExportButton({
  table,
  search,
}: {
  table: 'orders' | 'purchases' | 'users'
  search: {
    readonly q?: string | undefined
    readonly status?: string | undefined
    readonly sort?: string | undefined
    readonly test?: string | undefined
  }
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  async function run() {
    setBusy(true)
    setMessage('')
    try {
      const params = new URLSearchParams()
      for (const key of ['q', 'status', 'sort', 'test'] as const) {
        const value = search[key]
        if (value) params.set(key, value)
      }
      const response = await fetch(`/admin/export/${table}.csv?${params}`, {
        credentials: 'same-origin',
      })
      if (!response.ok) throw new Error(`Export failed: ${response.status}`)
      const blob = await response.blob()
      const name =
        /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ??
        `${table}.csv`
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 0)
      const limit = response.headers.get(EXPORT_TRUNCATED_HEADER)
      if (limit)
        setMessage(
          m.admin_list_export_truncated({
            limit: new Intl.NumberFormat('en-US').format(Number(limit)),
          }),
        )
    } catch {
      setMessage(m.admin_list_export_failed())
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span role="status" className="text-caption text-muted-foreground">
        {message}
      </span>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run()}>
        {busy ? m.admin_list_exporting() : m.admin_list_export()}
      </Button>
    </span>
  )
}
