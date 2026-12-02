import type { Database } from '@saas/db'
import { newId } from '@saas/shared'
import {
  BULK_JOB_TIME_FLOOR,
  type BulkJobOutcome,
  bulkJobOutcome,
  bulkJobSkipped,
  checkBulkJobTime,
} from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'

export type CleanupWorkspaceShareCards = (
  workspaceId: string,
  options?: { maxIndexes?: number },
) => Promise<
  // biome-ignore lint/suspicious/noConfusingVoidType: 保留已有无返回值清理回调的兼容性。
  { complete: boolean } | void
>

/** 定时任务每轮最多处理的已删除个人空间数（与删号路径的 maxIndexes 20 一致） */
export const PERSONAL_SHARE_CARDS_WORKSPACE_CAP = 20

/**
 * 删号后的个人空间不等内容保留期；成功标记与保留期内容清理互不影响。
 * 定时任务（未指定 workspaceId）每轮最多 20 个空间，按删除时间升序；
 * 删除时间不在下限与数据库当前时间之间的空间不处理并告警。
 */
export async function purgeDeletedPersonalWorkspaceShareCards(
  db: Database,
  cleanupShareCards: CleanupWorkspaceShareCards,
  workspaceId?: string,
  options?: {
    maxIndexes?: number
    now?: Date
    /**
     * 仅供测试：把定时任务路径（未指定 workspaceId）的候选空间收窄到给定 id。并行运行的测试文件
     * 共用一个库，不限范围时会处理别的用例刚删号的个人空间并写入完成标记，或让目标空间被更早的
     * 遗留空间挤出本轮上限。生产调用（jobs 的 cron 与删号路径）不传，此时候选查询与未加此选项前
     * 逐字相同；区间外探测、时钟检查、上限与报告仍按全库计算。传入时只会少选：清理回调与完成
     * 标记都只针对范围内的空间。指定 workspaceId 时本选项不起作用。
     * 测试中的调用必须传入（scripts/check-cleanup-scope.mjs 检查）。
     */
    workspaceIds?: readonly string[]
  },
): Promise<{ cleaned: number; failed: number; remaining: number; guard?: BulkJobOutcome }> {
  const sql = db.$client
  const floor = BULK_JOB_TIME_FLOOR.toISOString()
  // 范围条件紧跟在原条件之后、不带额外空白：不传 workspaceIds 时插入空片段，SQL 文本不变
  const workspaceIds = options?.workspaceIds
  const scope = workspaceIds
    ? workspaceIds.length
      ? sql` and o.id in ${sql([...workspaceIds])}`
      : sql` and false`
    : sql``
  const unfinished = sql`o.is_personal and o.deleted_at is not null
      ${workspaceId ? sql`and o.id=${workspaceId}` : sql``}
      and not exists(select 1 from audit_log l where l.workspace_id=o.id
        and l.action='workspace.share-cards.cleanup.completed')`
  let outOfRange = 0
  if (!workspaceId) {
    const [probe] = await sql<{ db_now: Date; out_of_range: number }[]>`
      select now() as db_now, (select count(*) from organization o where ${unfinished}
        and (o.deleted_at<${floor} or o.deleted_at>now()))::int as out_of_range`
    const verdict = checkBulkJobTime({
      appNow: options?.now ?? new Date(),
      dbNow: new Date(probe?.db_now ?? Number.NaN),
    })
    if (!verdict.ok)
      return { cleaned: 0, failed: 0, remaining: 0, guard: bulkJobSkipped(verdict.reason) }
    outOfRange = probe?.out_of_range ?? 0
  }
  const workspaces = await sql<{ id: string }[]>`select o.id from organization o
    where ${unfinished}
      ${workspaceId ? sql`` : sql`and o.deleted_at>=${floor} and o.deleted_at<=now()${scope}`}
    order by o.deleted_at, o.id
    ${workspaceId ? sql`` : sql`limit ${PERSONAL_SHARE_CARDS_WORKSPACE_CAP}`}`
  const cleanupOptions =
    options?.maxIndexes === undefined ? undefined : { maxIndexes: options.maxIndexes }
  let cleaned = 0
  let failed = 0
  let remaining = 0
  for (const workspace of workspaces) {
    try {
      const result = cleanupOptions
        ? await cleanupShareCards(workspace.id, cleanupOptions)
        : await cleanupShareCards(workspace.id)
      if (result?.complete === false) {
        remaining++
        continue
      }
      await sql`insert into audit_log (id,workspace_id,action,target_type,target_id)
        values (${newId()},${workspace.id},'workspace.share-cards.cleanup.completed','organization',${workspace.id})`
      cleaned++
    } catch {
      failed++
      log.error('workspace.personal-share-cards.cleanup.failed', { workspaceId: workspace.id })
    }
  }
  return {
    cleaned,
    failed,
    remaining,
    ...(!workspaceId && {
      guard: bulkJobOutcome({
        processed: workspaces.length,
        cap: PERSONAL_SHARE_CARDS_WORKSPACE_CAP,
        outOfRange,
      }),
    }),
  }
}

type Transaction = Parameters<Parameters<Database['$client']['begin']>[1]>[0]
type Scope = { readonly workspaceId: string } | { readonly userId: string }
export interface AiPurgeResult {
  messages: number
  conversations: number
  tasks: number
}

/** 单个事务的删除上限；大空间分多批提交，避免长时间持锁。 */
export const AI_PURGE_BATCH_SIZE = 500
/** 单次 cron 的批次上限；剩余数据留给下一轮。 */
export const AI_PURGE_MAX_BATCHES = 200

export const emptyAiPurge = (): AiPurgeResult => ({ messages: 0, conversations: 0, tasks: 0 })
export function addAiPurge(total: AiPurgeResult, batch: AiPurgeResult) {
  total.messages += batch.messages
  total.conversations += batch.conversations
  total.tasks += batch.tasks
}

/**
 * 删除一批 AI 内容，按外键顺序：评分 → 消息 → agent 轮次 → 无消息与轮次的对话 → 作品与举报 → 媒体任务。
 * 仍有 held 预扣，或一天内仍在生成（streaming / queued / running）的行跳过，等兜底处理器结算后下一轮再删；
 * 预扣、积分流水等财务记录不删，它们只以 ref_id 文本指向这些行。
 * 团队空间中的产出文件属于空间共享资产，只解除 source_task_id 引用、不删文件。
 */
export async function purgeAiBatch(
  sql: Transaction,
  scope: Scope,
  limit = AI_PURGE_BATCH_SIZE,
): Promise<AiPurgeResult & { authoredWorks: number }> {
  const byWorkspace = 'workspaceId' in scope
  const conversationScope = byWorkspace
    ? sql`c.workspace_id=${scope.workspaceId}`
    : sql`c.user_id=${scope.userId} and exists(select 1 from organization o where o.id=c.workspace_id and not o.is_personal)`
  const taskScope = byWorkspace
    ? sql`t.workspace_id=${scope.workspaceId}`
    : sql`t.user_id=${scope.userId} and exists(select 1 from organization o where o.id=t.workspace_id and not o.is_personal)`
  // 先选出本批消息，删除其上的评分（add-subject-chat），再删消息本身
  const batch = await sql<{ id: string }[]>`
    select m.id from ai_message m join ai_conversation c on c.id=m.conversation_id
    where ${conversationScope}
      and not (m.status='streaming' and m.updated_at>now()-interval '1 day')
      and not exists(select 1 from credit_hold h where h.workspace_id=m.workspace_id and h.status='held'
        and (h.id=m.hold_id or (h.ref_type='ai_message' and h.ref_id=m.id)))
    order by m.id limit ${limit} for update of m skip locked`
  const messageIds = batch.map((row) => row.id)
  let messages: { id: string }[] = []
  if (messageIds.length) {
    await sql`delete from ai_message_feedback where message_id in ${sql(messageIds)}`
    messages = await sql<{ id: string }[]>`
      delete from ai_message where id in ${sql(messageIds)} returning id`
  }
  // agent 对话的轮次记录（add-ai-agents）对对话是 restrict 外键：先删没有 held 预扣的轮次，
  // 仍在预扣中的轮次等兜底处理器结算后下一轮再删，其对话本批跳过
  await sql`delete from ai_agent_turn where id in (
    select t.id from ai_agent_turn t join ai_conversation c on c.id=t.conversation_id
    where ${conversationScope}
      and not exists(select 1 from credit_hold h where h.workspace_id=t.workspace_id and h.status='held'
        and (h.id=t.hold_id or (h.ref_type='agent_turn' and h.ref_id=t.id)))
    order by t.id limit ${limit})`
  const conversations = await sql<{ id: string }[]>`
    delete from ai_conversation where id in (
      select c.id from ai_conversation c where ${conversationScope}
        and not exists(select 1 from ai_message m where m.conversation_id=c.id)
        and not exists(select 1 from ai_agent_turn t where t.conversation_id=c.id)
      order by c.id limit ${limit}
    ) returning id`
  const tasks = await sql<{ id: string }[]>`
    select t.id from ai_task t where ${taskScope}
      and not (t.status in ('queued','running') and t.updated_at>now()-interval '1 day')
      and not exists(select 1 from credit_hold h where h.workspace_id=t.workspace_id and h.status='held'
        and (h.id=t.hold_id or (h.ref_type='ai_task' and h.ref_id=t.id)))
    order by t.id limit ${limit} for update of t skip locked`
  const taskIds = tasks.map((task) => task.id)
  const authoredWorks = byWorkspace
    ? []
    : await sql<{ id: string }[]>`
      select w.id from studio_work w join organization o on o.id=w.workspace_id
      where w.user_id=${scope.userId} and not o.is_personal order by w.id limit ${limit}`
  if (taskIds.length || authoredWorks.length) {
    // 插件停用时先清理待删除任务的作品，也分批清理删号用户在团队空间发布的作品。
    // 两组作品一起按文件 ID 加锁，遵循文件 → 作品的锁序，之后才解除文件对任务的引用。
    const taskWorks = taskIds.length ? sql`w.task_id in ${sql(taskIds)}` : sql`false`
    const authorWorks = authoredWorks.length
      ? sql`w.id in ${sql(authoredWorks.map((work) => work.id))}`
      : sql`false`
    const studioWorks = await sql<{ id: string }[]>`
      select w.id from studio_work w join file f on f.id=w.file_id
      where ${taskWorks} or ${authorWorks} order by f.id for update of f`
    if (studioWorks.length) {
      const workIds = studioWorks.map((row) => row.id)
      await sql`update studio_work set version=version+1 where id in ${sql(workIds)}`
      await sql`delete from studio_work where id in ${sql(workIds)}`
    }
  }
  if (taskIds.length) {
    await sql`update file set source_task_id=null,updated_at=now() where source_task_id in ${sql(taskIds)}`
    await sql`delete from ai_task where id in ${sql(taskIds)}`
  }
  return {
    messages: messages.length,
    conversations: conversations.length,
    tasks: taskIds.length,
    authoredWorks: authoredWorks.length,
  }
}

/**
 * 删号后清理该用户在团队空间的对话、消息、媒体任务和发布的作品（个人空间走保留期清理）。
 * 按已删除用户扫描，每批一个事务，批次总数有上限，剩余的留给下一轮。
 */
export async function purgeDeletedUserAiContent(
  db: Database,
  {
    batchSize = AI_PURGE_BATCH_SIZE,
    maxBatches = AI_PURGE_MAX_BATCHES,
    now = new Date(),
    userIds,
  }: {
    batchSize?: number
    maxBatches?: number
    now?: Date
    /**
     * 仅供测试：把候选的已删号用户收窄到给定 id。并行运行的测试文件共用一个库，不限范围时会删除
     * 别的用例删号用户的团队内容；库里遗留的、因 held 预扣无法删完的已删号用户（id 更早）还会占用
     * 批次，让 remaining 与“先删哪一批”的断言失败。生产调用（jobs 的 cron）不传，此时候选查询与
     * 未加此选项前逐字相同；时钟检查与批次上限不变。传入时只会少选：只删除范围内用户的内容。
     * 测试中的调用必须传入（scripts/check-cleanup-scope.mjs 检查）。
     */
    userIds?: readonly string[]
  } = {},
) {
  // 按身份删除、没有时间截止；仍检查应用与数据库时钟，偏差过大说明运行环境异常，本轮不执行。
  // 一天内仍在生成的行由 purgeAiBatch 以数据库时钟跳过。
  const [clock] = await db.$client<{ db_now: Date }[]>`select now() as db_now`
  const verdict = checkBulkJobTime({ appNow: now, dbNow: new Date(clock?.db_now ?? Number.NaN) })
  if (!verdict.ok)
    return { users: 0, ...emptyAiPurge(), remaining: false, guard: bulkJobSkipped(verdict.reason) }
  // 范围条件紧跟在原条件之后、不带额外空白：不传 userIds 时插入空片段，SQL 文本不变
  const scope = userIds
    ? userIds.length
      ? db.$client` and u.id in ${db.$client([...userIds])}`
      : db.$client` and false`
    : db.$client``
  // 占位邮箱与 deleteAccount 写入的格式一致，是"账号已删除"的唯一判据。
  const users = await db.$client<{ id: string }[]>`
    select u.id from "user" u where u.email='deleted+'||u.id::text||'@invalid' and (
      exists(select 1 from ai_conversation c join organization o on o.id=c.workspace_id
        where c.user_id=u.id and not o.is_personal)
      or exists(select 1 from ai_task t join organization o on o.id=t.workspace_id
        where t.user_id=u.id and not o.is_personal)
      or exists(select 1 from studio_work w join organization o on o.id=w.workspace_id
        where w.user_id=u.id and not o.is_personal))${scope}
    order by u.id`
  const total = emptyAiPurge()
  let batches = 0
  let remaining = false
  for (const { id } of users) {
    for (;;) {
      if (batches >= maxBatches) {
        remaining = true
        break
      }
      batches++
      const batch = await db.$client.begin((sql) => purgeAiBatch(sql, { userId: id }, batchSize))
      addAiPurge(total, batch)
      // 一批不满说明该用户剩下的都是被跳过的行（held 预扣或仍在生成）。
      if (
        Math.max(batch.messages, batch.conversations, batch.tasks, batch.authoredWorks) < batchSize
      )
        break
    }
    if (remaining) break
  }
  return {
    users: users.length,
    ...total,
    remaining,
    guard: bulkJobOutcome({ processed: batches, cap: maxBatches, capReached: remaining }),
  }
}
