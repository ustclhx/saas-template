import type { Database } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { AppError, newId, normalizeSignupEmail } from '@saas/shared'
import {
  BULK_JOB_TIME_FLOOR,
  bulkJobOutcome,
  bulkJobSkipped,
  checkBulkJobTime,
} from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthEndpoint } from 'better-auth/api'
import { z } from 'zod'
import {
  type CleanupWorkspaceShareCards,
  purgeDeletedPersonalWorkspaceShareCards,
} from './ai-content-cleanup.ts'
import { type AuthContextSource, requireFreshSession } from './fresh-session.ts'

export type DeletionKind = 'account' | 'workspace'
export type DeletionTransaction = Parameters<Parameters<Database['$client']['begin']>[1]>[0]
export interface DeletionContext {
  readonly actorUserId: string
  readonly ip?: string | null
  readonly workspaceIds: readonly string[]
  readonly db: Database
}
export interface DeletionStep {
  /** External provider calls belong here, outside the database transaction. */
  readonly before?: (context: DeletionContext) => Promise<void>
  /** Database writes only; throwing rolls back the entire deletion. */
  readonly execute?: (context: DeletionContext, sql: DeletionTransaction) => Promise<void>
  /**
   * 删除事务提交后的外部清理（例如 agent 对话实例）。失败只记日志、不影响已完成的删除，
   * 步骤须自带兜底（重试或自清理）；`context` 与 before / execute 收到的是同一对象。
   */
  readonly after?: (context: DeletionContext) => Promise<void>
}
// 按登记编号保存：同一编号再次登记时原位覆盖（顺序不变），插件初始化失败后重试或重复执行只留一份
const steps: Record<DeletionKind, Map<string, DeletionStep>> = {
  account: new Map(),
  workspace: new Map(),
}
/**
 * 应用启动（或 Worker 插件 setup）时登记。`id` 在同一 kind 内唯一，约定以插件编号开头（如 `studio:works`）；
 * 同一 `id` 再次登记覆盖原步骤并保持原位置。返回的撤销函数供测试使用，只撤销本次登记的步骤。
 */
export function registerDeletionStep(
  kind: DeletionKind,
  id: string,
  step: DeletionStep,
): () => void {
  steps[kind].set(id, step)
  return () => {
    if (steps[kind].get(id) === step) steps[kind].delete(id)
  }
}
/** 已登记的步骤编号（按登记顺序），供测试核对重试后的登记结果 */
export function deletionStepIds(kind: DeletionKind): readonly string[] {
  return [...steps[kind].keys()]
}
interface Options {
  readonly cleanupShareCards?: CleanupWorkspaceShareCards | undefined
  readonly additionalSteps?: readonly DeletionStep[]
  readonly auth: AuthContextSource
  readonly db: Database
  readonly headers: Headers
  readonly kv?: Pick<KeyValueStore, 'delete'> | undefined
  readonly clientIp?: string | null | undefined
}
/** 提交后的清理逐个执行，单个失败不阻塞其余步骤 */
async function runAfterSteps(steps: readonly DeletionStep[], context: DeletionContext) {
  for (const step of steps) {
    if (!step.after) continue
    try {
      await step.after(context)
    } catch (error) {
      log.warn('deletion.after-step.failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      })
    }
  }
}
function fail(
  code: string,
  message: string,
  status = 403,
  details?: Record<string, unknown>,
): never {
  throw new AppError(code, message, { status, ...(details ? { details } : {}) })
}
async function freshInTransaction(sql: DeletionTransaction, token: string, recent: boolean) {
  const [row] = await sql<
    { id: string; email: string; created_at: string; impersonated_by: string | null }[]
  >`
    select u.id,u.email,s.created_at,s.impersonated_by from session s join "user" u on u.id=s.user_id
    where s.token=${token} and s.expires_at>now() and not coalesce(u.banned,false)`
  if (!row) fail('SESSION_REQUIRED', 'Sign in required', 401)
  if (recent && (row.impersonated_by || Date.now() - new Date(row.created_at).getTime() > 600000))
    fail('REAUTHENTICATION_REQUIRED', 'Sign out and sign in again within ten minutes')
  return row
}
/** Reserved exclusively for short-lived deletion credentials; never audit storage. */
export const DELETION_CLEANUP_PREFIX = 'deletion-cleanup:'
async function saveCleanup(
  sql: DeletionTransaction,
  keys: readonly string[],
  kv?: Pick<KeyValueStore, 'delete'>,
) {
  if (!kv || !keys.length) return null
  const id = newId()
  await sql`insert into verification (id,identifier,value,expires_at,created_at,updated_at)
    values (${id},${DELETION_CLEANUP_PREFIX + id},${JSON.stringify([...new Set(keys)])},now()+interval '24 hours',now(),now())`
  return id
}
async function runCleanup(
  db: Database,
  kv: Pick<KeyValueStore, 'delete'>,
  id: string,
  keys: readonly string[],
) {
  const results = await Promise.allSettled(keys.map((key) => kv.delete(`auth:${key}`)))
  const failed = results.filter((result) => result.status === 'rejected').length
  if (failed) {
    log.warn('deletion.credential-cache.cleanup.failed', { reason: 'cache-delete-failed', failed })
    return false
  }
  await db.$client`delete from verification where id=${id} and identifier=${DELETION_CLEANUP_PREFIX + id}`
  return true
}
/** 每轮最多处理的清单数（过期删除与重试合计，add-ops-safeguards D2） */
export const DELETION_CLEANUP_CAP = 200

/**
 * Retry only reserved manifests. No KV/network operations occur inside a DB transaction.
 * 每轮最多 200 个清单，按 expires_at 升序：先删除已过期清单，再重试未过期清单。
 * 应用与数据库时钟偏差超过 5 分钟时不执行；expires_at 早于下限的清单不删除并告警。
 * 清单存在 verification 表里：Better Auth 默认在 findVerificationValue 查库后清理 verification 表中的
 * 所有过期记录，因此这里不能依赖过期清单仍然存在（过期清单本来也只删除、不重试）。
 */
export async function retryDeletionCleanup(
  db: Database,
  kv: Pick<KeyValueStore, 'delete'>,
  {
    now = new Date(),
    manifestIds,
  }: {
    now?: Date
    /**
     * 仅供测试：把候选清单收窄到给定 verification id。并行运行的测试文件共用一个库，不限范围的
     * 重试会处理别的用例的清单、让双方的计数断言互相干扰。生产调用（jobs 的 cron）不传，此时两条
     * 候选查询与未加此选项前逐字相同；区间外探测、时钟检查与上限报告仍按全库计算。传入时只会少选：
     * 过期删除与缓存重试都只针对范围内的清单。
     * 测试中的调用必须传入（scripts/check-cleanup-scope.mjs 检查）。
     */
    manifestIds?: readonly string[]
  } = {},
) {
  const reserved = `${DELETION_CLEANUP_PREFIX}%`
  const floor = BULK_JOB_TIME_FLOOR.toISOString()
  const [probe] = await db.$client<{ db_now: Date; out_of_range: number }[]>`
    select now() as db_now, (select count(*) from verification
      where identifier like ${reserved} and expires_at<${floor})::int as out_of_range`
  const dbNow = new Date(probe?.db_now ?? Number.NaN)
  const verdict = checkBulkJobTime({ appNow: now, dbNow })
  if (!verdict.ok) return { completed: 0, failed: 0, guard: bulkJobSkipped(verdict.reason) }
  // 范围条件紧跟在原条件之后、不带额外空白：不传 manifestIds 时插入空片段，SQL 文本不变
  const scope = () =>
    manifestIds
      ? manifestIds.length
        ? db.$client` and id in ${db.$client([...manifestIds])}`
        : db.$client` and false`
      : db.$client``
  const expired = await db.$client<{ id: string }[]>`
    delete from verification where id in (select id from verification
      where identifier like ${reserved} and expires_at>=${floor} and expires_at<=now()${scope()}
      order by expires_at, id limit ${DELETION_CLEANUP_CAP})
    returning id`
  const rows = await db.$client<{ id: string; value: string }[]>`
    select id,value from verification where identifier like ${reserved} and expires_at>now()${scope()}
    order by expires_at, id limit ${DELETION_CLEANUP_CAP - expired.length}`
  let completed = 0
  let failed = 0
  for (const row of rows) {
    if (await runCleanup(db, kv, row.id, JSON.parse(row.value))) completed++
    else failed++
  }
  return {
    completed,
    failed,
    guard: bulkJobOutcome({
      processed: expired.length + rows.length,
      cap: DELETION_CLEANUP_CAP,
      outOfRange: probe?.out_of_range ?? 0,
    }),
  }
}
async function finishCleanup(
  db: Database,
  kv: Pick<KeyValueStore, 'delete'> | undefined,
  id: string | null,
) {
  if (!kv || !id) return
  try {
    const [row] = await db.$client<
      { value: string }[]
    >`select value from verification where id=${id}`
    if (!row || (await runCleanup(db, kv, id, JSON.parse(row.value)))) return
  } catch {
    // The deletion transaction already committed; storage failure cannot undo it.
  }
  fail('DELETION_CLEANUP_FAILED', 'Deletion completed; credential cache cleanup needs retry', 503, {
    deletionCompleted: true,
  })
}
async function softDelete(
  sql: DeletionTransaction,
  id: string,
  actorId: string,
  ip: string | null,
) {
  const owners = await sql<
    { user_id: string }[]
  >`select user_id from member where organization_id=${id} and role='owner'`
  await sql`update organization set deleted_at=now(),updated_at=now() where id=${id}`
  await sql`update invitation set status='canceled',updated_at=now() where organization_id=${id} and status='pending'`
  // metadata is text in the installed API key schema. Parse without a SQL JSON cast so malformed
  // unrelated metadata cannot prevent deleting a workspace.
  const keys = await sql<
    { id: string; metadata: string | null }[]
  >`select id,metadata from apikey where enabled=true`
  for (const key of keys) {
    let metadata: { workspace_id?: string; workspaceId?: string } | null
    try {
      metadata = key.metadata ? JSON.parse(key.metadata) : null
    } catch {
      continue
    }
    if (metadata?.workspace_id === id || metadata?.workspaceId === id)
      await sql`update apikey set enabled=false,updated_at=now() where id=${key.id}`
  }
  const sessions = await sql<
    { token: string }[]
  >`update session set active_organization_id=null,updated_at=now() where active_organization_id=${id} returning token`
  await sql`delete from member where organization_id=${id}`
  await sql`insert into audit_log (id,actor_user_id,workspace_id,action,target_type,target_id,ip,meta)
    values (${newId()},${actorId},${id},'workspace.deleted','organization',${id},${ip},${JSON.stringify({ originalOwnerUserIds: owners.map((owner) => owner.user_id) })}::jsonb)`
  return sessions.map((session) => session.token)
}
export async function deleteTeamWorkspace(
  options: Options & { readonly workspaceId: string; readonly multiTenant?: boolean },
) {
  const fresh = await requireFreshSession(options)
  if (options.multiTenant === false) fail('TEAM_WORKSPACES_DISABLED', 'Team accounts are read-only')
  const workspaceId = z.uuid().parse(options.workspaceId)
  const workspace = await options.db.query.organization.findFirst({
    where: (o, { eq, and, isNull }) => and(eq(o.id, workspaceId), isNull(o.deletedAt)),
    with: { members: true },
  })
  if (!workspace) fail('WORKSPACE_NOT_FOUND', 'Account not found', 404)
  if (workspace.isPersonal)
    fail('PERSONAL_WORKSPACE', 'Delete your user account to delete the personal account')
  if (
    !workspace.members.some((member) => member.userId === fresh.user.id && member.role === 'owner')
  )
    fail('WORKSPACE_PERMISSION', 'Only owners can delete a team account')
  const context = {
    ip: options.clientIp ?? null,
    db: options.db,
    actorUserId: fresh.user.id,
    workspaceIds: [workspaceId],
  }
  const registered = [...steps.workspace.values(), ...(options.additionalSteps ?? [])]
  for (const step of registered) await step.before?.(context)
  const keys = await options.db.$client.begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`owner:${fresh.user.id}`},0))`
    await sql`select pg_advisory_xact_lock(hashtextextended(${`ws:${workspaceId}`},0))`
    await freshInTransaction(sql, fresh.session.token, false)
    const [workspace] = await sql<{ is_personal: boolean; role: string }[]>`
      select o.is_personal,m.role from organization o join member m on m.organization_id=o.id
      where o.id=${workspaceId} and o.deleted_at is null and m.user_id=${fresh.user.id}`
    if (!workspace) fail('WORKSPACE_NOT_FOUND', 'Account not found', 404)
    if (workspace.is_personal)
      fail('PERSONAL_WORKSPACE', 'Delete your user account to delete the personal account')
    if (workspace.role !== 'owner')
      fail('WORKSPACE_PERMISSION', 'Only owners can delete a team account')
    for (const step of registered) await step.execute?.(context, sql)
    const keys = await softDelete(sql, workspaceId, fresh.user.id, options.clientIp ?? null)
    return saveCleanup(sql, keys, options.kv)
  })
  await runAfterSteps(registered, context)
  await finishCleanup(options.db, options.kv, keys)
  return { deleted: true }
}
/** Installed Better Auth 1.7.7 uses plain verification identifiers by default. */
function belongsToUser(row: { identifier: string; value: string }, id: string, email: string) {
  if (row.value === id) return true // password reset / two factor challenges
  if (
    ['sign-in', 'email-verification', 'forget-password'].some(
      (type) => row.identifier === `${type}-otp-${email}`,
    )
  )
    return true
  if (row.identifier.startsWith(`change-email-otp-${email}-`)) return true
  if (row.identifier.startsWith('magic-link:')) {
    try {
      return JSON.parse(row.value).email?.toLowerCase() === email.toLowerCase()
    } catch {
      return false
    }
  }
  return false
}
function growthEmails(email: string) {
  const emails = new Set([email.trim().toLowerCase()])
  try {
    emails.add(normalizeSignupEmail(email))
  } catch {
    // 无法规范化的历史邮箱只按小写原值匹配。
  }
  return [...emails]
}
/** 仍是某个团队的唯一所有者时拒绝删号，并列出这些团队 */
async function assertNotSoleOwner(sql: Database['$client'] | DeletionTransaction, userId: string) {
  const blocked = await sql<{ id: string; name: string; slug: string }[]>`
    select o.id,o.name,o.slug from organization o join member m on m.organization_id=o.id
    where m.user_id=${userId} and m.role='owner' and not o.is_personal and o.deleted_at is null
    and not exists(select 1 from member other where other.organization_id=o.id and other.role='owner' and other.user_id<>${userId})`
  if (blocked.length)
    fail('SOLE_WORKSPACE_OWNER', 'Transfer or delete these team accounts first', 409, {
      workspaces: blocked,
    })
}
export async function deleteAccount(options: Options) {
  const fresh = await requireFreshSession(options)
  if (fresh.session.impersonatedBy || Date.now() - fresh.session.createdAt.getTime() > 600000)
    fail('REAUTHENTICATION_REQUIRED', 'Sign out and sign in again within ten minutes')
  const context = {
    ip: options.clientIp ?? null,
    db: options.db,
    actorUserId: fresh.user.id,
    workspaceIds: [fresh.user.id],
  }
  const registered = [...steps.account.values(), ...(options.additionalSteps ?? [])]
  // 前置步骤会在支付平台取消订阅，数据库回滚也撤不回，所以先查一遍再做；事务内拿锁后再查，防并发变更
  await assertNotSoleOwner(options.db.$client, fresh.user.id)
  for (const step of registered) await step.before?.(context)
  const keys = await options.db.$client.begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`owner:${fresh.user.id}`},0))`
    const current = await freshInTransaction(sql, fresh.session.token, true)
    const workspaces = await sql<
      { id: string }[]
    >`select organization_id as id from member where user_id=${current.id} order by organization_id`
    for (const workspace of workspaces)
      await sql`select pg_advisory_xact_lock(hashtextextended(${`ws:${workspace.id}`},0))`
    await assertNotSoleOwner(sql, current.id)
    for (const step of registered) await step.execute?.(context, sql)
    const personal = await sql<
      { id: string }[]
    >`select o.id from organization o join member m on m.organization_id=o.id where m.user_id=${current.id} and o.is_personal and o.deleted_at is null`
    const cacheKeys: string[] = [`active-sessions-${current.id}`]
    for (const workspace of personal)
      cacheKeys.push(...(await softDelete(sql, workspace.id, current.id, options.clientIp ?? null)))
    const sessions = await sql<
      { token: string }[]
    >`delete from session where user_id=${current.id} returning token`
    cacheKeys.push(...sessions.map((session) => session.token))
    const verification = await sql<
      { id: string; identifier: string; value: string }[]
    >`select id,identifier,value from verification`
    const owned = verification.filter((row) => belongsToUser(row, current.id, current.email))
    for (const row of owned) {
      await sql`delete from verification where id=${row.id}`
      // Verification is database-only; reusable email keys must never be deleted in KV.
    }
    await sql`delete from account where user_id=${current.id}`
    await sql`delete from two_factor where user_id=${current.id}`
    await sql`delete from apikey where reference_id=${current.id}`
    const memberships = await sql<
      { id: string; organization_id: string; role: string }[]
    >`delete from member where user_id=${current.id} returning id,organization_id,role`
    for (const membership of memberships)
      await sql`insert into audit_log (id,actor_user_id,workspace_id,action,target_type,target_id,ip,meta)
      values (${newId()},${current.id},${membership.organization_id},'workspace.member_removed','member',${membership.id},
      ${options.clientIp ?? null},${JSON.stringify({ targetUserId: current.id, oldRole: membership.role, newRole: null, reason: 'account_deleted' })}::jsonb)`
    await sql`update invitation set status='canceled',updated_at=now() where status='pending' and (inviter_id=${current.id} or lower(email)=lower(${current.email}))`
    // 原邮箱被替换前删除增长名单记录；两张表按 normalizeSignupEmail 规范化存储。
    const emails = growthEmails(current.email)
    await sql`delete from newsletter_subscriber where email in ${sql(emails)}`
    await sql`delete from waitlist where email in ${sql(emails)}`
    await sql`delete from notification where user_id=${current.id}`
    await sql`delete from user_attribution where user_id=${current.id}`
    await sql`delete from analytics_delivery where event_key=${`sign_up:${current.id}`}`
    await sql`update "user" set email=${`deleted+${current.id}@invalid`},name='',image=null,locale=null,timezone=null,email_verified=false,two_factor_enabled=false,banned=true,ban_reason='Account deleted',ban_expires=null,updated_at=now() where id=${current.id}`
    await sql`insert into audit_log (id,actor_user_id,action,target_type,target_id,ip,meta) values (${newId()},${current.id},'account.deleted','user',${current.id},${options.clientIp ?? null},${JSON.stringify({ anonymized: true, deletedPersonalWorkspaceIds: personal.map((workspace) => workspace.id) })}::jsonb)`
    return saveCleanup(sql, cacheKeys, options.kv)
  })
  await runAfterSteps(registered, context)
  const cleanup = await Promise.allSettled([
    finishCleanup(options.db, options.kv, keys),
    ...(options.cleanupShareCards
      ? [
          purgeDeletedPersonalWorkspaceShareCards(
            options.db,
            options.cleanupShareCards,
            fresh.user.id,
            { maxIndexes: 20 },
          ).then((result) => {
            if (result.failed)
              throw new AppError('DELETION_CLEANUP_FAILED', 'Share card cleanup failed')
          }),
        ]
      : []),
  ])
  for (const [index, result] of cleanup.entries()) {
    if (result.status === 'rejected')
      log.warn('deletion.external-cleanup.failed', {
        reason: index === 0 ? 'credential-cleanup-failed' : 'share-card-cleanup-failed',
      })
  }
  if (cleanup.some((result) => result.status === 'rejected'))
    fail('DELETION_CLEANUP_FAILED', 'Deletion completed; external cleanup needs retry', 503, {
      deletionCompleted: true,
    })
  return { deleted: true }
}
/** Mount before the native organization plugin. The HTTP endpoints validate signed cookies in DB. */
export function deletionPlugin(
  db: Database,
  kv?: Pick<KeyValueStore, 'delete'>,
  multiTenant = true,
  additionalSteps?: readonly DeletionStep[],
  clientIp?: string | null,
  cleanupShareCards?: CleanupWorkspaceShareCards,
) {
  const endpoint = (kind: DeletionKind) =>
    createAuthEndpoint(
      `/deletion/${kind}`,
      {
        method: 'POST',
        body: kind === 'workspace' ? z.object({ workspaceId: z.uuid() }) : z.object({}),
        requireHeaders: true,
      },
      async (ctx) => {
        try {
          const options = {
            db,
            kv,
            clientIp,
            cleanupShareCards,
            ...(additionalSteps ? { additionalSteps } : {}),
            headers: ctx.headers,
            auth: { $context: Promise.resolve(ctx.context) },
          }
          return ctx.json(
            kind === 'account'
              ? await deleteAccount(options)
              : await deleteTeamWorkspace({
                  ...options,
                  multiTenant,
                  workspaceId: (ctx.body as unknown as { workspaceId: string }).workspaceId,
                }),
          )
        } catch (error) {
          if (!(error instanceof AppError)) throw error
          throw new APIError(
            error.status === 401
              ? 'UNAUTHORIZED'
              : error.status === 404
                ? 'NOT_FOUND'
                : error.status === 409
                  ? 'CONFLICT'
                  : error.status === 503
                    ? 'SERVICE_UNAVAILABLE'
                    : 'FORBIDDEN',
            { code: error.code, message: error.message, ...error.details },
          )
        }
      },
    )
  return {
    id: 'deletion',
    init(ctx) {
      const storage = ctx.options.secondaryStorage
      if (!storage) return
      // Installed Better Auth reads some OTP challenges cache-first. DB-only verification
      // prevents stale challenges being rebound to a new account with the same email.
      // KV has no compare-and-delete, so do not touch reusable verification cache keys.
      return {
        options: {
          secondaryStorage: {
            ...storage,
            get: (key) =>
              key.startsWith('verification:') ? Promise.resolve(null) : storage.get(key),
            getAndDelete: (key) =>
              key.startsWith('verification:') ? Promise.resolve(null) : storage.getAndDelete(key),
            set: (key, value, ttl) =>
              key.startsWith('verification:') ? Promise.resolve() : storage.set(key, value, ttl),
            delete: (key) =>
              key.startsWith('verification:') ? Promise.resolve() : storage.delete(key),
          },
        },
      }
    },
    endpoints: { deleteAccount: endpoint('account'), deleteWorkspace: endpoint('workspace') },
  } satisfies BetterAuthPlugin
}
