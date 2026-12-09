import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  request,
} from '@playwright/test'
import { studioConfigSchema } from '../../../../plugins/studio/src/config.ts'
import templateConfig from '../../../../template.config.ts'
import { stubTurnstile } from '../turnstile.ts'
import { guidancePrefix } from './accounts.ts'
import { expect, local, query, runId, sqlLiteral } from './support.ts'

/*
 * add-media-studio 10.3 的共用工具：界面文案（中英）、访客上下文、作品状态只读查询、后台队列定位与公开媒体探测。
 * 证据只含 ID、状态、HTTP 状态码、cf-cache-status 与审计 ID；不含提示词、媒体签名或邮箱。
 */

type Bundle = 'studio' | 'gallery' | 'studio-admin'
const bundles = new Map<string, Record<string, string>>()
function bundle(locale: 'en' | 'zh', name: Bundle) {
  const key = `${locale}/${name}`
  let messages = bundles.get(key)
  if (!messages) {
    messages = JSON.parse(
      readFileSync(
        new URL(
          `../../../../plugins/studio/${name === 'studio-admin' ? 'messages-admin' : 'messages'}/${locale}/${name}.json`,
          import.meta.url,
        ),
        'utf8',
      ),
    ) as Record<string, string>
    bundles.set(key, messages)
  }
  return messages
}

const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 账号语言优先于 Cookie：按中英两种文案精确匹配，不要求验收账号切换界面语言。 */
export function studioText(name: Bundle, key: string, params: Record<string, string> = {}) {
  const values = (['en', 'zh'] as const).map((locale) => {
    const message = bundle(locale, name)[key]
    if (message === undefined) throw new Error(`Missing Studio message ${name}.${key}`)
    let pattern = escapePattern(message)
    for (const [param, value] of Object.entries(params))
      pattern = pattern.replaceAll(escapePattern(`{${param}}`), value)
    return pattern
  })
  return new RegExp(`^(?:${[...new Set(values)].join('|')})$`)
}

export const studioSettings = studioConfigSchema.parse(templateConfig.plugins.studio ?? {})

/** 每个运行与步骤的固定标记：写在提示词与标题中，响应丢失或重跑时可从只读库恢复，不重复付费。 */
export function studioIdentity(step: string) {
  return createHash('sha256').update(`${runId}:studio:${step}`).digest('hex').slice(0, 16)
}

/**
 * 访客上下文。`bypass` 带一个无效的会话 Cookie：服务端按未登录渲染，但不读写共享页面缓存
 * （page-cache 的 hasSessionCookie），状态变化后的检查立即看到回源结果；`anonymous` 是纯匿名访客。
 */
export async function visitorContext(browser: Browser, kind: 'bypass' | 'anonymous') {
  const baseURL = process.env.STAGING_URL ?? ''
  const context = await browser.newContext({ baseURL })
  if (local)
    await context.setExtraHTTPHeaders({
      'cf-connecting-ip': `198.51.100.${1 + Math.floor(Math.random() * 254)}`,
    })
  if (kind === 'bypass')
    await context.addCookies([
      { name: 'better-auth.session_token', value: 'studio-acceptance-cache-bypass', url: baseURL },
    ])
  return context
}

export async function visitorPage(context: BrowserContext) {
  const page = await context.newPage()
  await stubTurnstile(page)
  return page
}

/** 公开媒体探测用无 Cookie 的请求上下文，与浏览器缓存无关。 */
export function mediaClient(): Promise<APIRequestContext> {
  return request.newContext({
    baseURL: process.env.STAGING_URL ?? '',
    ...(local && { extraHTTPHeaders: { 'cf-connecting-ip': '198.51.100.250' } }),
  })
}

export type StudioWorkRow = {
  id: string
  fileId: string
  slug: string
  site: string
  kind: 'image' | 'video'
  visibility: 'public' | 'private'
  moderation: 'pending' | 'approved' | 'hidden' | 'removed'
  version: number
  reportCount: number
  title: string
}

export async function readWork(fileId: string) {
  const rows = await query<StudioWorkRow>(`select id, file_id as "fileId", slug, site, kind,
    visibility, moderation, version, report_count as "reportCount", title
    from studio_work where file_id=${sqlLiteral(fileId)}`)
  expect(rows.length, '一个产出文件最多一个作品').toBeLessThanOrEqual(1)
  return rows[0]
}

export async function awaitWork(
  fileId: string,
  accept: (work: StudioWorkRow) => boolean,
  timeout = 30_000,
) {
  let current: StudioWorkRow | undefined
  await expect
    .poll(
      async () => {
        current = await readWork(fileId)
        return current !== undefined && accept(current)
      },
      { timeout, intervals: [500, 1_000, 2_000] },
    )
    .toBe(true)
  return current as StudioWorkRow
}

export async function auditIds(workId: string, action: string) {
  return (
    await query<{ id: string }>(`select id from audit_log where action=${sqlLiteral(action)}
      and target_type='studio_work' and target_id=${sqlLiteral(workId)} order by id`)
  ).map((row) => row.id)
}

/** 后台队列每页 50 条，按队列排序定位作品所在页（待审核按发布时间升序，其他队列降序）。 */
export async function reviewQueueOffset(workId: string, queue: 'pending' | 'reported') {
  const id = sqlLiteral(workId)
  const predicate =
    queue === 'pending'
      ? `w.moderation='pending' and w.visibility='public'`
      : `w.report_count > 0 and exists (select 1 from studio_report r
          where r.work_id=w.id and r.resolved_at is null)`
  const comparison = queue === 'pending' ? '<' : '>'
  const [row] = await query<{ rank: number; found: boolean }>(`select
    (select count(*)::int from studio_work w, studio_work t where t.id=${id} and ${predicate}
      and (w.published_at, w.id) ${comparison} (t.published_at, t.id)) as rank,
    exists (select 1 from studio_work w where w.id=${id} and ${predicate}) as found`)
  if (!row?.found) throw new Error(`${guidancePrefix}作品 ${workId} 不在后台 ${queue} 队列`)
  return Math.floor(row.rank / 50) * 50
}

export type MediaObservation = {
  status: number
  cfCacheStatus: string | null
  contentRange?: string | null
  elapsedMs?: number
}

export async function probeMedia(
  client: APIRequestContext,
  path: string,
  range?: string,
): Promise<MediaObservation & { acceptRanges: string | null; cacheControl: string | null }> {
  const response = await client.get(path, {
    headers: range ? { Range: range } : {},
    maxRedirects: 0,
  })
  const headers = response.headers()
  // 只读取头部；正文丢弃，不写入证据
  await response.body().catch(() => undefined)
  return {
    status: response.status(),
    cfCacheStatus: headers['cf-cache-status'] ?? null,
    contentRange: headers['content-range'] ?? null,
    acceptRanges: headers['accept-ranges'] ?? null,
    cacheControl: headers['cache-control'] ?? null,
  }
}

/** 有界等待某个地址返回期望状态；每次观察都记录，超时后由调用方决定失败与说明。 */
export async function observeUntil<T extends { status: number }>(
  probe: () => Promise<T>,
  done: (observation: T) => boolean,
  { attempts, intervalMs }: { attempts: number; intervalMs: number },
) {
  const started = Date.now()
  const observations: (T & { elapsedMs: number })[] = []
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs))
    const observation = { ...(await probe()), elapsedMs: Date.now() - started }
    observations.push(observation)
    if (done(observation)) return { reached: true, observations }
  }
  return { reached: false, observations }
}
