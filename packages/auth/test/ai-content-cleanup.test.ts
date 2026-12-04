import type { Database } from '@saas/db'
import { newId } from '@saas/shared'
import { BULK_JOB_TIME_FLOOR } from '@saas/shared/bulk-job'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  purgeDeletedPersonalWorkspaceShareCards,
  purgeDeletedUserAiContent,
} from '../src/ai-content-cleanup.ts'
import {
  DELETION_CLEANUP_CAP,
  DELETION_CLEANUP_PREFIX,
  deleteAccount,
  deleteTeamWorkspace,
  retryDeletionCleanup,
} from '../src/deletion.ts'
import { cleanupExpiredWorkspaces, EXPIRED_WORKSPACE_CAP } from '../src/workspace-lifecycle.ts'
import { cookieHeader, recordingDb, setup, signUpBody, testUsers } from './helpers.ts'

const users = testUsers('ai-cleanup')
const growthEmails: string[] = []
const app = () =>
  setup({
    rateLimiter: { limit: async () => ({ success: true }) },
    config: { auth: { turnstile: false }, tenancy: { multiTenant: true } },
  })
type App = ReturnType<typeof app>

const deletedIds: string[] = []
afterAll(async () => {
  const sql = app().db.$client
  const domain = users.email('x').split('@')[1] ?? ''
  const userIds = [
    ...deletedIds,
    ...(await sql<{ id: string }[]>`select id from "user" where email like ${`%@${domain}`}`).map(
      (u) => u.id,
    ),
  ]
  // 个人空间的 id 即用户 id
  const ids = [...new Set([...users.createdOrgs, ...userIds])]
  if (ids.length) {
    await sql`delete from ai_message_feedback where workspace_id in ${sql(ids)}`
    await sql`delete from ai_message where workspace_id in ${sql(ids)}`
    await sql`delete from ai_agent_turn where workspace_id in ${sql(ids)}`
    await sql`delete from ai_conversation where workspace_id in ${sql(ids)}`
    await sql`delete from file where workspace_id in ${sql(ids)}`
    await sql`delete from ai_task where workspace_id in ${sql(ids)}`
    await sql`delete from credit_ledger where workspace_id in ${sql(ids)}`
    await sql`delete from credit_hold where workspace_id in ${sql(ids)}`
    await sql`delete from notification where workspace_id in ${sql(ids)} or user_id in ${sql(ids)}`
  }
  if (growthEmails.length) {
    await sql`delete from newsletter_subscriber where email in ${sql(growthEmails)}`
    await sql`delete from waitlist where email in ${sql(growthEmails)}`
  }
  // 已删号用户的邮箱被替换，按 id 改回测试域名，交给 testUsers 统一清理。
  for (const id of deletedIds)
    await sql`update "user" set email=${users.email('cleanup')} where id=${id}`
  await users.cleanup()
})

async function actor(a: App, name: string) {
  const email = users.email(name)
  const response = await a.post('/sign-up/email', signUpBody(email))
  expect(response.status).toBe(200)
  const { user } = (await response.json()) as { user: { id: string } }
  const cookie = cookieHeader(response)
  return {
    id: user.id,
    email,
    options: {
      auth: a.auth,
      db: a.db,
      headers: new Headers({ cookie }),
      clientIp: a.ip,
    },
  }
}
async function team(a: App, members: { id: string; role: string }[]) {
  const id = newId()
  users.createdOrgs.push(id)
  await a.db.$client`insert into organization (id,name,slug) values (${id},'AI cleanup',${id})`
  for (const member of members)
    await a.db
      .$client`insert into member (id,organization_id,user_id,role) values (${newId()},${id},${member.id},${member.role})`
  return id
}
const pricing = { mode: 'per_call', credits: 1 }
async function hold(
  a: App,
  workspaceId: string,
  userId: string,
  ref: { type: 'ai_task' | 'ai_message' | 'agent_turn'; id: string },
  status: 'held' | 'captured',
) {
  const id = newId()
  await a.db
    .$client`insert into credit_hold (id,workspace_id,user_id,amount,status,ref_type,ref_id,captured_amount)
    values (${id},${workspaceId},${userId},5,${status},${ref.type},${ref.id},${status === 'captured' ? 5 : 0})`
  return id
}
/** 一段对话（含两条消息）与一个带产出文件的媒体任务；heldMessage 让助手消息保持 held 预扣。 */
async function content(
  a: App,
  workspaceId: string,
  userId: string,
  { heldMessage = false, heldTask = false } = {},
) {
  const sql = a.db.$client
  const conversation = newId()
  // 对象对话（add-subject-chat）：带 subject 字段与首条 system 上下文，已完成的回复带评分
  await sql`insert into ai_conversation (id,workspace_id,user_id,model_key,subject_type,subject_id)
    values (${conversation},${workspaceId},${userId},'m','report',${newId()})`
  await sql`insert into ai_message (id,conversation_id,workspace_id,role) values (${newId()},${conversation},${workspaceId},'system')`
  const assistant = newId()
  const holdId = await hold(
    a,
    workspaceId,
    userId,
    { type: 'ai_message', id: assistant },
    heldMessage ? 'held' : 'captured',
  )
  await sql`insert into ai_message (id,conversation_id,workspace_id,role) values (${newId()},${conversation},${workspaceId},'user')`
  await sql`insert into ai_message (id,conversation_id,workspace_id,role,status,hold_id)
    values (${assistant},${conversation},${workspaceId},'assistant',${heldMessage ? 'streaming' : 'completed'},${holdId})`
  if (!heldMessage)
    await sql`insert into ai_message_feedback (id,workspace_id,message_id,user_id,rating,comment,model_key,subject_type)
      values (${newId()},${workspaceId},${assistant},${userId},'down','too long','m','report')`
  const task = newId()
  const taskHold = await hold(
    a,
    workspaceId,
    userId,
    { type: 'ai_task', id: task },
    heldTask ? 'held' : 'captured',
  )
  await sql`insert into ai_task (id,workspace_id,user_id,kind,model_key,pricing,status,input,provider,provider_request_key,hold_id,deadline_at)
    values (${task},${workspaceId},${userId},'image','m',${JSON.stringify(pricing)}::jsonb,${heldTask ? 'running' : 'succeeded'},'{}'::jsonb,'fake',${task},${taskHold},now()+interval '1 hour')`
  const file = newId()
  await sql`insert into file (id,workspace_id,user_id,purpose,status,r2_key,mime,size,source_task_id)
    values (${file},${workspaceId},${userId},'ai_output','ready',${`test/${file}`},'image/png',1,${task})`
  await sql`insert into credit_ledger (id,workspace_id,user_id,delta,type,ref_type,ref_id)
    values (${newId()},${workspaceId},${userId},-5,'consume','ai_message',${assistant})`
  return { conversation, assistant, holdId, task, taskHold, file }
}
async function counts(a: App, workspaceId: string, userId?: string) {
  const sql = a.db.$client
  const by = userId ? sql`and user_id=${userId}` : sql``
  const [row] = await sql<
    { conversations: number; messages: number; tasks: number; files: number }[]
  >`select
    (select count(*)::int from ai_conversation where workspace_id=${workspaceId} ${by}) as conversations,
    (select count(*)::int from ai_message m where m.workspace_id=${workspaceId}
      and m.conversation_id in (select id from ai_conversation where workspace_id=${workspaceId} ${by})) as messages,
    (select count(*)::int from ai_task where workspace_id=${workspaceId} ${by}) as tasks,
    (select count(*)::int from file where workspace_id=${workspaceId} ${by}) as files`
  return row
}
async function feedbackCount(a: App, workspaceId: string, userId?: string) {
  const sql = a.db.$client
  const [row] = await sql<{ n: number }[]>`select count(*)::int as n from ai_message_feedback
    where workspace_id=${workspaceId} ${userId ? sql`and user_id=${userId}` : sql``}`
  return row?.n
}
async function finance(a: App, workspaceId: string) {
  const sql = a.db.$client
  return {
    ledger:
      await sql`select id,delta,type,ref_id from credit_ledger where workspace_id=${workspaceId} order by id`,
    holds:
      await sql`select id,status,amount,captured_amount from credit_hold where workspace_id=${workspaceId} order by id`,
  }
}

describe('AI content deletion in workerd', () => {
  it('invalidates personal share cards immediately on account deletion and retries failures before retention ends', async () => {
    const a = app()
    const target = await actor(a, 'share-personal')
    deletedIds.push(target.id)
    const other = await actor(a, 'share-other')
    const cleanupShareCards = vi.fn(async (_workspaceId: string) => {})
    cleanupShareCards.mockRejectedValueOnce(new Error('provider-secret'))
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(deleteAccount({ ...target.options, cleanupShareCards })).rejects.toMatchObject({
        code: 'DELETION_CLEANUP_FAILED',
        details: { deletionCompleted: true },
      })
      expect(warning).toHaveBeenCalled()
      expect(JSON.stringify(warning.mock.calls)).toContain('share-card-cleanup-failed')
      expect(JSON.stringify(warning.mock.calls)).not.toContain('provider-secret')
    } finally {
      warning.mockRestore()
    }
    expect(cleanupShareCards).toHaveBeenCalledWith(target.id, { maxIndexes: 20 })
    const second = await actor(a, 'share-second-deleted')
    deletedIds.push(second.id)
    await deleteAccount(second.options)
    cleanupShareCards.mockClear()
    cleanupShareCards.mockImplementation(async (workspaceId) => {
      if (workspaceId === target.id) throw new Error('storage unavailable')
    })
    // 走定时任务路径但只看本用例的空间：并行测试文件删号的个人空间不交给本用例的回调、不被写完成标记
    const workspaceIds = [target.id, second.id, other.id]
    expect(
      await purgeDeletedPersonalWorkspaceShareCards(a.db, cleanupShareCards, undefined, {
        workspaceIds,
      }),
    ).toMatchObject({ failed: 1 })
    expect(cleanupShareCards).toHaveBeenCalledWith(target.id)
    expect(cleanupShareCards).toHaveBeenCalledWith(second.id)
    expect(cleanupShareCards).not.toHaveBeenCalledWith(other.id)
    const marks = (workspaceId: string) => a.db
      .$client`select id from audit_log where workspace_id=${workspaceId}
      and action='workspace.share-cards.cleanup.completed'`
    expect(await marks(target.id)).toHaveLength(0)
    expect(await marks(second.id)).toHaveLength(1)
    cleanupShareCards.mockClear()
    cleanupShareCards.mockImplementation(async () => {})
    await purgeDeletedPersonalWorkspaceShareCards(a.db, cleanupShareCards, undefined, {
      workspaceIds,
    })
    expect(await marks(target.id)).toHaveLength(1)
    expect(cleanupShareCards).toHaveBeenCalledWith(target.id)
    expect(cleanupShareCards).not.toHaveBeenCalledWith(second.id)
    cleanupShareCards.mockClear()
    await purgeDeletedPersonalWorkspaceShareCards(a.db, cleanupShareCards, undefined, {
      workspaceIds,
    })
    expect(cleanupShareCards).not.toHaveBeenCalledWith(target.id)
    const [workspace] = await a.db
      .$client`select deleted_at>now()-interval '30 days' as retained from organization where id=${target.id}`
    expect(workspace?.retained).toBe(true)
  })

  it('bounds account deletion cleanup and only marks completion after cron finishes the remainder', async () => {
    const a = app()
    const target = await actor(a, 'share-bounded')
    deletedIds.push(target.id)
    let indexes = 23
    const cleanupShareCards = vi.fn(
      async (_workspaceId: string, options?: { maxIndexes?: number }) => {
        indexes -= Math.min(indexes, options?.maxIndexes ?? indexes)
        return { complete: indexes === 0 }
      },
    )
    await expect(deleteAccount({ ...target.options, cleanupShareCards })).resolves.toEqual({
      deleted: true,
    })
    expect(indexes).toBe(3)
    const marks = () => a.db.$client`select id from audit_log where workspace_id=${target.id}
      and action='workspace.share-cards.cleanup.completed'`
    expect(await marks()).toHaveLength(0)
    // 定时任务路径（不指定 workspaceId），只看本空间
    await purgeDeletedPersonalWorkspaceShareCards(a.db, cleanupShareCards, undefined, {
      workspaceIds: [target.id],
    })
    expect(indexes).toBe(0)
    expect(await marks()).toHaveLength(1)
  })

  it('isolates expired workspace failures and retries without touching active or retained spaces', async () => {
    const a = app()
    const owner = await actor(a, 'share-team')
    const expired = await team(a, [{ id: owner.id, role: 'owner' }])
    const otherExpired = await team(a, [{ id: owner.id, role: 'owner' }])
    const active = await team(a, [{ id: owner.id, role: 'owner' }])
    const retained = await team(a, [{ id: owner.id, role: 'owner' }])
    for (const workspaceId of [expired, otherExpired, retained])
      await deleteTeamWorkspace({ ...owner.options, workspaceId })
    for (const workspaceId of [expired, otherExpired])
      await a.db
        .$client`update organization set deleted_at=now()-interval '31 days' where id=${workspaceId}`
    const cleanupShareCards = vi.fn(async (workspaceId: string) => {
      if (workspaceId === expired) throw new Error('storage unavailable')
    })
    // 范围含未到期与保留期内的空间，验证它们不会被处理
    const workspaceIds = [expired, otherExpired, active, retained]
    expect(await cleanupExpiredWorkspaces(a.db, { cleanupShareCards, workspaceIds })).toMatchObject(
      { failed: 1 },
    )
    const marks = (workspaceId: string) => a.db
      .$client`select id from audit_log where workspace_id=${workspaceId}
      and action='workspace.cleanup.completed'`
    expect(await marks(expired)).toHaveLength(0)
    expect(await marks(otherExpired)).toHaveLength(1)
    cleanupShareCards.mockImplementation(async () => {})
    const result = await cleanupExpiredWorkspaces(a.db, { cleanupShareCards, workspaceIds })
    expect(result).toMatchObject({ cleaned: 1, failed: 0 })
    expect(await marks(expired)).toHaveLength(1)
    expect(cleanupShareCards).toHaveBeenCalledWith(expired)
    expect(cleanupShareCards).toHaveBeenCalledWith(otherExpired)
    expect(cleanupShareCards).not.toHaveBeenCalledWith(active)
    expect(cleanupShareCards).not.toHaveBeenCalledWith(retained)
  })

  it('purges an expired workspace in batches, keeps held rows until settled and finance intact', async () => {
    const a = app()
    const owner = await actor(a, 'owner')
    const id = await team(a, [{ id: owner.id, role: 'owner' }])
    await content(a, id, owner.id)
    await content(a, id, owner.id)
    const pending = await content(a, id, owner.id, { heldMessage: true, heldTask: true })
    await deleteTeamWorkspace({ ...owner.options, workspaceId: id })
    const before = await finance(a, id)
    await a.db.$client`update organization set deleted_at=now()-interval '31 days' where id=${id}`

    // 批大小 1、最多 2 批：一轮删不完，标记 remaining，留给下一轮
    const workspaceIds = [id]
    const first = await cleanupExpiredWorkspaces(a.db, {
      batchSize: 1,
      maxBatches: 2,
      workspaceIds,
    })
    expect(first.ai.remaining).toBe(true)
    const result = await cleanupExpiredWorkspaces(a.db, { workspaceIds })
    expect(result.ai.remaining).toBe(false)
    // held 预扣的消息与任务（及其对话）保留到兜底处理器结算之后
    expect(await counts(a, id)).toEqual({ conversations: 1, messages: 1, tasks: 1, files: 3 })
    expect(await a.db.$client`select id from ai_message where workspace_id=${id}`).toMatchObject([
      { id: pending.assistant },
    ])
    // 产出文件不由本任务删除（文件清理负责），只解除对已删除任务的引用
    expect(
      await a.db
        .$client`select id from file where workspace_id=${id} and source_task_id is not null`,
    ).toMatchObject([{ id: pending.file }])

    // 兜底处理器结算：预扣释放，消息与任务进入终态
    const sql = a.db.$client
    await sql`update credit_hold set status='released' where id in ${sql([pending.holdId, pending.taskHold])}`
    await sql`update ai_message set status='failed' where id=${pending.assistant}`
    await sql`update ai_task set status='failed' where id=${pending.task}`
    await cleanupExpiredWorkspaces(a.db, { workspaceIds })
    expect(await counts(a, id)).toMatchObject({ conversations: 0, messages: 0, tasks: 0 })
    expect(await feedbackCount(a, id)).toBe(0)
    const after = await finance(a, id)
    expect(after.ledger).toEqual(before.ledger)
    expect(after.holds.map((h) => h.id)).toEqual(before.holds.map((h) => h.id))
    expect(await cleanupExpiredWorkspaces(a.db, { workspaceIds })).toMatchObject({
      cleaned: 0,
      ai: { messages: 0, conversations: 0, tasks: 0 },
    })
  })

  it('purges agent conversations with their turns; a turn with a held hold waits for settlement', async () => {
    const a = app()
    const owner = await actor(a, 'agent-owner')
    const id = await team(a, [{ id: owner.id, role: 'owner' }])
    const sql = a.db.$client
    const agentConversation = async (held: boolean) => {
      const conversation = newId()
      await sql`insert into ai_conversation (id,workspace_id,user_id,model_key,kind,agent_id)
        values (${conversation},${id},${owner.id},'m','agent','assistant')`
      const turn = newId()
      const holdId = await hold(
        a,
        id,
        owner.id,
        { type: 'agent_turn', id: turn },
        held ? 'held' : 'captured',
      )
      await sql`insert into ai_agent_turn (id,workspace_id,user_id,conversation_id,request_id,model_key,pricing,hold_id,status)
        values (${turn},${id},${owner.id},${conversation},${newId()},'m',${JSON.stringify(pricing)}::jsonb,${holdId},${held ? 'running' : 'completed'})`
      return { conversation, holdId }
    }
    await agentConversation(false)
    const running = await agentConversation(true)
    await deleteTeamWorkspace({ ...owner.options, workspaceId: id })
    await sql`update organization set deleted_at=now()-interval '31 days' where id=${id}`

    await cleanupExpiredWorkspaces(a.db, { workspaceIds: [id] })
    expect(
      await sql`select id from ai_conversation where workspace_id=${id} and kind='agent'`,
    ).toMatchObject([{ id: running.conversation }])
    await sql`update credit_hold set status='released' where id=${running.holdId}`
    await cleanupExpiredWorkspaces(a.db, { workspaceIds: [id] })
    expect(await sql`select id from ai_conversation where workspace_id=${id}`).toHaveLength(0)
    expect(await sql`select id from ai_agent_turn where workspace_id=${id}`).toHaveLength(0)
    expect(await sql`select id from credit_hold where workspace_id=${id}`).toHaveLength(2)
  })

  it('keeps AI content of a soft-deleted workspace inside the retention period', async () => {
    const a = app()
    const owner = await actor(a, 'retained')
    const id = await team(a, [{ id: owner.id, role: 'owner' }])
    await content(a, id, owner.id)
    await deleteTeamWorkspace({ ...owner.options, workspaceId: id })
    await cleanupExpiredWorkspaces(a.db, { workspaceIds: [id] })
    expect(await counts(a, id)).toEqual({ conversations: 1, messages: 3, tasks: 1, files: 1 })
  })

  it('deletes a deleted member’s team AI content without touching other members or credits', async () => {
    const a = app()
    const owner = await actor(a, 'team-owner')
    const member = await actor(a, 'team-member')
    deletedIds.push(member.id)
    const id = await team(a, [
      { id: owner.id, role: 'owner' },
      { id: member.id, role: 'member' },
    ])
    await content(a, id, owner.id)
    const mine = await content(a, id, member.id)
    const pending = await content(a, id, member.id, { heldMessage: true })
    // 个人空间内容走保留期规则，删号清理不处理
    await content(a, member.id, member.id)
    const before = await finance(a, id)

    await deleteAccount(member.options)
    // 删号事务只做账号匿名化；对话等由 jobs 清理分批删除
    expect(await counts(a, id, member.id)).toMatchObject({ conversations: 2, tasks: 2 })
    // 只清理本用例删号的用户：并行文件删号用户的团队内容不删、不计入，遗留用户不占批次
    const result = await purgeDeletedUserAiContent(a.db, {
      batchSize: 1,
      maxBatches: 1000,
      userIds: [member.id],
    })
    expect(result.remaining).toBe(false)

    // 仍有 held 预扣的消息及其对话保留；任务与其余内容已删除
    expect(await counts(a, id, member.id)).toEqual({
      conversations: 1,
      messages: 1,
      tasks: 0,
      files: 2,
    })
    expect(
      await a.db
        .$client`select m.id from ai_message m join ai_conversation c on c.id=m.conversation_id
        where c.user_id=${member.id} and c.workspace_id=${id}`,
    ).toMatchObject([{ id: pending.assistant }])
    // 团队空间的共享产出文件保留，只解除对已删除任务的引用
    expect(await a.db.$client`select source_task_id from file where id=${mine.file}`).toMatchObject(
      [{ source_task_id: null }],
    )
    expect(await counts(a, id, owner.id)).toEqual({
      conversations: 1,
      messages: 3,
      tasks: 1,
      files: 1,
    })
    expect(await counts(a, member.id, member.id)).toEqual({
      conversations: 1,
      messages: 3,
      tasks: 1,
      files: 1,
    })
    // 评分随消息删除，其他成员与个人空间的评分保留
    expect(await feedbackCount(a, id, member.id)).toBe(0)
    expect(await feedbackCount(a, id, owner.id)).toBe(1)
    expect(await feedbackCount(a, member.id)).toBe(1)
    expect(await finance(a, id)).toEqual(before)
  })

  it('removes growth records and notifications, keeping audit rows free of the email', async () => {
    const a = app()
    const target = await actor(a, 'growth')
    const other = await actor(a, 'growth-other')
    deletedIds.push(target.id)
    const sql = a.db.$client
    growthEmails.push(target.email, other.email)
    await sql`insert into newsletter_subscriber (id,email,confirm_token)
      values (${newId()},${target.email},${newId()}),(${newId()},${other.email},${newId()})`
    await sql`insert into waitlist (id,email) values (${newId()},${target.email}),(${newId()},${other.email})`
    const workspace = await team(a, [{ id: other.id, role: 'owner' }])
    // 邀请会写入 workspace.member_invited 审计；审计行永久保留，不得包含受邀邮箱
    const invited = await a.post(
      '/organization/invite-member',
      { organizationId: workspace, email: target.email, role: 'member' },
      { cookie: other.options.headers.get('cookie') ?? '' },
    )
    expect(invited.status).toBe(200)
    await sql`insert into member (id,organization_id,user_id,role) values (${newId()},${workspace},${target.id},'member')`
    await sql`insert into notification (id,user_id,workspace_id,type,title)
      values (${newId()},${target.id},${workspace},'test','team'),(${newId()},${target.id},null,'test','global'),
        (${newId()},${other.id},${workspace},'test','other')`

    await deleteAccount(target.options)
    const emails = sql([target.email, other.email])
    expect(
      (await sql`select email from newsletter_subscriber where email in ${emails}`).map(
        (r) => r.email,
      ),
    ).toEqual([other.email])
    expect(
      (await sql`select email from waitlist where email in ${emails}`).map((r) => r.email),
    ).toEqual([other.email])
    expect(await sql`select id from notification where user_id=${target.id}`).toHaveLength(0)
    expect(await sql`select id from notification where user_id=${other.id}`).toHaveLength(1)
    // 审计行保留，但不再含原邮箱（用户行已匿名化，审计页显示为已删除用户）
    const audits = await sql<{ action: string; meta: unknown }[]>`select action,meta from audit_log
      where workspace_id=${workspace} or actor_user_id=${target.id} or target_id=${target.id}`
    expect(audits.map((row) => row.action)).toEqual(
      expect.arrayContaining(['workspace.member_invited', 'account.deleted']),
    )
    expect(JSON.stringify(audits).toLowerCase()).not.toContain(target.email.toLowerCase())
  })
})

describe('cleanup safeguards (add-ops-safeguards 1.2)', () => {
  const completed = (a: App, workspaceId: string) => a.db
    .$client`select id from audit_log where workspace_id=${workspaceId}
      and action='workspace.cleanup.completed'`

  it('expired workspaces: retention replaced by 0 skips the round; a 1970 deletion time is never cleaned and is reported', async () => {
    const a = app()
    const owner = await actor(a, 'guard-team')
    const corrupted = await team(a, [{ id: owner.id, role: 'owner' }])
    const expired = await team(a, [{ id: owner.id, role: 'owner' }])
    for (const workspaceId of [corrupted, expired])
      await deleteTeamWorkspace({ ...owner.options, workspaceId })
    await a.db
      .$client`update organization set deleted_at='1970-01-01T00:00:00Z' where id=${corrupted}`
    await a.db
      .$client`update organization set deleted_at=now()-interval '31 days' where id=${expired}`
    // 区间外探测仍按全库统计，范围只收窄候选空间
    const workspaceIds = [corrupted, expired]
    expect(await cleanupExpiredWorkspaces(a.db, { retentionDays: 0, workspaceIds })).toMatchObject({
      cleaned: 0,
      guard: { processed: 0, tripped: [{ reason: 'retention-too-short' }] },
    })
    expect(await completed(a, expired)).toHaveLength(0)
    const result = await cleanupExpiredWorkspaces(a.db, { workspaceIds })
    expect(result.guard.tripped).toContainEqual(
      expect.objectContaining({ reason: 'rows-out-of-range' }),
    )
    expect(await completed(a, expired)).toHaveLength(1)
    expect(await completed(a, corrupted)).toHaveLength(0)
    await a.db.$client`update organization set deleted_at=now() where id=${corrupted}`
  })

  it('expired workspaces: caps spaces per round and handles the earliest deletion first', async () => {
    const a = app()
    const owner = await actor(a, 'guard-cap')
    const older = await team(a, [{ id: owner.id, role: 'owner' }])
    const newer = await team(a, [{ id: owner.id, role: 'owner' }])
    for (const workspaceId of [newer, older])
      await deleteTeamWorkspace({ ...owner.options, workspaceId })
    // 创建顺序与删除时间相反，验证按删除时间而不是 id 排序
    await a.db.$client`update organization set deleted_at='2024-01-02T00:00:00Z' where id=${older}`
    await a.db.$client`update organization set deleted_at='2024-01-03T00:00:00Z' where id=${newer}`
    const workspaceIds = [older, newer]
    const first = await cleanupExpiredWorkspaces(a.db, { workspaceCap: 1, workspaceIds })
    expect(first.guard).toMatchObject({ processed: 1, capReached: true })
    expect(await completed(a, older)).toHaveLength(1)
    expect(await completed(a, newer)).toHaveLength(0)
    await cleanupExpiredWorkspaces(a.db, { workspaceCap: 1, workspaceIds })
    expect(await completed(a, newer)).toHaveLength(1)
  })

  it('expired workspaces: workspaceIds only narrows candidates; without it the query text is unchanged', async () => {
    const { db, queries } = recordingDb()
    const candidates = () => {
      const found = queries.filter((q) => q.query.startsWith('select o.id from organization o'))
      queries.length = 0
      expect(found).toHaveLength(1)
      return found[0]
    }
    // 生产 cron 不传 workspaceIds：候选查询须与加入该选项前逐字相同（文本取自加入前的实现）。
    // 上限 0 只执行查询、不处理任何空间，不会动到并行用例的数据。
    // cleanup-scope: unscoped-ok 上限为 0，不处理任何空间
    await cleanupExpiredWorkspaces(db, { workspaceCap: 0 })
    const unscoped = candidates()
    expect(unscoped?.query).toBe(`select o.id from organization o
    where o.deleted_at>=$1 and o.deleted_at<=$2
      and (not exists(select 1 from audit_log l where l.workspace_id=o.id and l.action='workspace.cleanup.completed')
        or exists(select 1 from ai_conversation c where c.workspace_id=o.id)
        or exists(select 1 from ai_task t where t.workspace_id=o.id))
    order by o.deleted_at, o.id
    limit $3`)
    // postgres.js 把数字参数序列化为文本
    expect(unscoped?.params).toEqual([BULK_JOB_TIME_FLOOR.toISOString(), expect.any(String), '0'])

    const a = app()
    const owner = await actor(a, 'guard-scope')
    const inside = await team(a, [{ id: owner.id, role: 'owner' }])
    const outside = await team(a, [{ id: owner.id, role: 'owner' }])
    for (const workspaceId of [inside, outside]) {
      await deleteTeamWorkspace({ ...owner.options, workspaceId })
      await a.db
        .$client`update organization set deleted_at=now()-interval '31 days' where id=${workspaceId}`
    }
    // 收窄后只多一个 id 条件，其余文本与参数顺序不变；范围外的到期空间不处理
    expect(await cleanupExpiredWorkspaces(db, { workspaceIds: [inside] })).toMatchObject({
      cleaned: 1,
    })
    const scoped = candidates()
    expect(scoped?.query).toBe(
      unscoped?.query
        .replace('o.id))\n    order by', 'o.id)) and o.id in ($3)\n    order by')
        .replace('limit $3', 'limit $4'),
    )
    expect(scoped?.params).toEqual([
      BULK_JOB_TIME_FLOOR.toISOString(),
      expect.any(String),
      inside,
      String(EXPIRED_WORKSPACE_CAP),
    ])
    expect(await completed(a, inside)).toHaveLength(1)
    expect(await completed(a, outside)).toHaveLength(0)
    // 空范围不选任何空间
    expect(await cleanupExpiredWorkspaces(db, { workspaceIds: [] })).toMatchObject({ cleaned: 0 })
    expect(candidates()?.query).toContain('o.id)) and false\n    order by')
    expect(await cleanupExpiredWorkspaces(a.db, { workspaceIds: [outside] })).toMatchObject({
      cleaned: 1,
    })
  })

  it('personal share cards: a deletion time outside the floor..now range is skipped and reported', async () => {
    const a = app()
    const target = await actor(a, 'guard-share')
    deletedIds.push(target.id)
    await deleteAccount(target.options)
    await a.db
      .$client`update organization set deleted_at='1970-01-01T00:00:00Z' where id=${target.id}`
    const cleanupShareCards = vi.fn(async (_workspaceId: string) => {})
    // 区间外探测仍按全库计算；候选只看本空间
    const result = await purgeDeletedPersonalWorkspaceShareCards(
      a.db,
      cleanupShareCards,
      undefined,
      {
        workspaceIds: [target.id],
      },
    )
    expect(cleanupShareCards).not.toHaveBeenCalled()
    expect(result.guard?.tripped).toContainEqual(
      expect.objectContaining({ reason: 'rows-out-of-range' }),
    )
    await a.db.$client`update organization set deleted_at=now() where id=${target.id}`
  })

  // 删除清单测试在临时表里放过期清单：Better Auth 默认在 findVerificationValue 查库后清理
  // verification 表中的所有过期记录，并行的认证测试随时可能删掉真表里的过期清单。单连接上手动开启事务，建同名临时表遮蔽真表
  // （只有本连接可见），用例结束回滚。app 账号没有建临时表的权限，这里用 migrator 连接。
  const withShadowVerification = async (
    run: (db: Database, queries: { query: string; params: unknown[] }[]) => Promise<void>,
  ) => {
    const { db, queries } = recordingDb({ max: 1, migrator: true })
    await db.$client`begin`
    try {
      await db.$client`create temp table verification (like verification including all) on commit drop`
      queries.length = 0
      await run(db, queries)
    } finally {
      await db.$client`rollback`
      await db.$client.end()
    }
  }

  it('deletion credential manifests: an expiry before the floor is kept and reported; clock skew skips the round', async () => {
    await withShadowVerification(async (db) => {
      const id = newId()
      await db.$client`insert into verification (id,identifier,value,expires_at,created_at,updated_at)
        values (${id},${DELETION_CLEANUP_PREFIX + id},'[]','1970-01-01T00:00:00Z',now(),now())`
      const kv = { delete: vi.fn(async () => {}) }
      expect(
        await retryDeletionCleanup(db, kv, {
          now: new Date(Date.now() + 600_000),
          manifestIds: [id],
        }),
      ).toMatchObject({ completed: 0, failed: 0, guard: { tripped: [{ reason: 'clock-skew' }] } })
      // 只处理本用例的清单：不限范围时会完成并删除并行的 deletion.test 留下的清单
      const result = await retryDeletionCleanup(db, kv, { manifestIds: [id] })
      expect(result.guard.tripped).toContainEqual(
        expect.objectContaining({ reason: 'rows-out-of-range' }),
      )
      expect(await db.$client`select id from verification where id=${id}`).toHaveLength(1)
    })
  })

  // 生产 cron 不传 workspaceIds：个人空间候选查询须与加入该选项前逐字相同（文本取自加入前的实现）。
  // 第三行是原实现中 workspaceId 的空片段，只剩缩进空白；用 ${''} 保留这些行尾空格
  const SHARE_CARD_CANDIDATES = `select o.id from organization o
    where o.is_personal and o.deleted_at is not null
      ${''}
      and not exists(select 1 from audit_log l where l.workspace_id=o.id
        and l.action='workspace.share-cards.cleanup.completed')
      and o.deleted_at>=$1 and o.deleted_at<=now()
    order by o.deleted_at, o.id
    limit $2`
  const shareCardCandidates = (queries: { query: string; params: unknown[] }[]) => {
    const found = queries.filter((q) => q.query.startsWith('select o.id from organization o'))
    queries.length = 0
    expect(found).toHaveLength(1)
    return found[0] as (typeof queries)[0]
  }

  it('personal share cards: without workspaceIds the candidate query is unchanged', async () => {
    const { db, queries } = recordingDb()
    // 回调全部失败：不写完成标记、不改动任何数据，只是把别的用例的空间 id 交给这个 mock
    const cleanupShareCards = vi.fn(async (_workspaceId: string) => {
      throw new Error('read only')
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // cleanup-scope: unscoped-ok 回调全部失败，不写完成标记，不改动任何数据
      expect(await purgeDeletedPersonalWorkspaceShareCards(db, cleanupShareCards)).toMatchObject({
        cleaned: 0,
        remaining: 0,
      })
    } finally {
      error.mockRestore()
      await db.$client.end()
    }
    const candidates = shareCardCandidates(queries)
    expect(candidates.query).toBe(SHARE_CARD_CANDIDATES)
    // postgres.js 把数字参数序列化为文本
    expect(candidates.params).toEqual([BULK_JOB_TIME_FLOOR.toISOString(), '20'])
  })

  it('personal share cards: workspaceIds only narrows candidates; an earlier deleted workspace outside the scope is untouched', async () => {
    const { db, queries } = recordingDb()
    const a = app()
    const outside = await actor(a, 'share-scope-outside')
    const inside = await actor(a, 'share-scope-inside')
    deletedIds.push(outside.id, inside.id)
    for (const target of [outside, inside]) await deleteAccount(target.options)
    // 范围外的空间删除得更早，不限范围时会先被选中
    await a.db
      .$client`update organization set deleted_at=now()-interval '1 minute' where id=${outside.id}`
    const cleanupShareCards = vi.fn(async (_workspaceId: string) => {})
    const marks = (workspaceId: string) => a.db
      .$client`select id from audit_log where workspace_id=${workspaceId}
      and action='workspace.share-cards.cleanup.completed'`
    try {
      expect(
        await purgeDeletedPersonalWorkspaceShareCards(db, cleanupShareCards, undefined, {
          workspaceIds: [inside.id],
        }),
      ).toMatchObject({ cleaned: 1, failed: 0 })
      // 收窄后只多一个 id 条件，其余文本不变；上限仍是全局常量
      const scoped = shareCardCandidates(queries)
      expect(scoped.query).toBe(
        SHARE_CARD_CANDIDATES.replace(
          'o.deleted_at<=now()\n',
          'o.deleted_at<=now() and o.id in ($2)\n',
        ).replace('limit $2', 'limit $3'),
      )
      expect(scoped.params).toEqual([BULK_JOB_TIME_FLOOR.toISOString(), inside.id, '20'])
      expect(cleanupShareCards.mock.calls).toEqual([[inside.id]])
      expect(await marks(inside.id)).toHaveLength(1)
      expect(await marks(outside.id)).toHaveLength(0)
      // 空范围不选任何空间
      expect(
        await purgeDeletedPersonalWorkspaceShareCards(db, cleanupShareCards, undefined, {
          workspaceIds: [],
        }),
      ).toMatchObject({ cleaned: 0 })
      expect(shareCardCandidates(queries).query).toContain('o.deleted_at<=now() and false\n')
      expect(cleanupShareCards).toHaveBeenCalledTimes(1)
      expect(await marks(outside.id)).toHaveLength(0)
    } finally {
      await db.$client.end()
    }
  })

  // 生产 cron 不传 userIds：已删号用户的候选查询须与加入该选项前逐字相同（文本取自加入前的实现）
  const DELETED_USERS = `
    select u.id from "user" u where u.email='deleted+'||u.id::text||'@invalid' and (
      exists(select 1 from ai_conversation c join organization o on o.id=c.workspace_id
        where c.user_id=u.id and not o.is_personal)
      or exists(select 1 from ai_task t join organization o on o.id=t.workspace_id
        where t.user_id=u.id and not o.is_personal)
      or exists(select 1 from studio_work w join organization o on o.id=w.workspace_id
        where w.user_id=u.id and not o.is_personal))
    order by u.id`
  const deletedUsers = (queries: { query: string; params: unknown[] }[]) => {
    const found = queries.filter((q) => q.query.includes('select u.id from "user" u'))
    queries.length = 0
    expect(found).toHaveLength(1)
    return found[0] as (typeof queries)[0]
  }

  it('deleted users: without userIds the candidate query is unchanged', async () => {
    const { db, queries } = recordingDb()
    try {
      // cleanup-scope: unscoped-ok 批次上限为 0，只执行候选查询，不删除任何内容
      const result = await purgeDeletedUserAiContent(db, { maxBatches: 0 })
      expect(result).toMatchObject({ messages: 0, conversations: 0, tasks: 0 })
    } finally {
      await db.$client.end()
    }
    const candidates = deletedUsers(queries)
    expect(candidates.query).toBe(DELETED_USERS)
    expect(candidates.params).toEqual([])
  })

  it('deleted users: userIds only narrows candidates; an earlier deleted user outside the scope keeps their content', async () => {
    const { db, queries } = recordingDb()
    const a = app()
    const owner = await actor(a, 'users-scope-owner')
    // 先注册的用户 id 更小（UUIDv7），不限范围时会先被处理
    const outside = await actor(a, 'users-scope-outside')
    const inside = await actor(a, 'users-scope-inside')
    deletedIds.push(outside.id, inside.id)
    const id = await team(a, [
      { id: owner.id, role: 'owner' },
      { id: outside.id, role: 'member' },
      { id: inside.id, role: 'member' },
    ])
    for (const member of [outside, inside]) {
      await content(a, id, member.id)
      await deleteAccount(member.options)
    }
    try {
      expect(
        await purgeDeletedUserAiContent(db, { maxBatches: 1, userIds: [inside.id] }),
      ).toMatchObject({ users: 1, conversations: 1, tasks: 1, remaining: false })
      // 收窄后只多一个 id 条件，其余文本不变
      const scoped = deletedUsers(queries)
      expect(scoped.query).toBe(
        DELETED_USERS.replace('o.is_personal))\n', 'o.is_personal)) and u.id in ($1)\n'),
      )
      expect(scoped.params).toEqual([inside.id])
      expect(await counts(a, id, inside.id)).toMatchObject({ conversations: 0, tasks: 0 })
      expect(await counts(a, id, outside.id)).toMatchObject({ conversations: 1, tasks: 1 })
      // 空范围不选任何用户
      expect(await purgeDeletedUserAiContent(db, { userIds: [] })).toMatchObject({ users: 0 })
      expect(deletedUsers(queries).query).toContain('o.is_personal)) and false\n')
      expect(await counts(a, id, outside.id)).toMatchObject({ conversations: 1, tasks: 1 })
      expect(await purgeDeletedUserAiContent(a.db, { userIds: [outside.id] })).toMatchObject({
        users: 1,
        conversations: 1,
        tasks: 1,
      })
    } finally {
      await db.$client.end()
    }
  })

  // 生产 cron 不传 manifestIds：两条候选查询须与加入该选项前逐字相同（文本取自加入前的实现）
  const RETRY_EXPIRED = `
    delete from verification where id in (select id from verification
      where identifier like $1 and expires_at>=$2 and expires_at<=now()
      order by expires_at, id limit $3)
    returning id`
  const RETRY_LIVE = `
    select id,value from verification where identifier like $1 and expires_at>now()
    order by expires_at, id limit $2`
  const retryCandidates = (queries: { query: string; params: unknown[] }[]) => {
    const found = queries.filter((q) =>
      /delete from verification where id in|select id,value/.test(q.query),
    )
    queries.length = 0
    expect(found).toHaveLength(2)
    return found as [(typeof queries)[0], (typeof queries)[0]]
  }

  it('deletion credential manifests: without manifestIds the candidate queries are unchanged', async () => {
    // 单连接上手动开启事务，先建同名临时表遮蔽真表（临时表在 search_path 中优先），最后回滚。
    // 不限范围的过期删除（delete … returning）只作用于临时表：既不改动数据，也不会在回滚前
    // 锁住真表的清单行、阻塞并行文件对这些行的修改。缓存删除全部失败，作为第二道保险。
    // 真表里只放未过期的清单：Better Auth 默认在 findVerificationValue 查库后清理 verification 表中的
    // 所有过期记录，并行的认证测试随时可能删掉真表里的过期行。过期清单放在临时表里（只有本连接可见），用它确认删除确实落在临时表。
    // app 账号没有建临时表的权限，这里用 migrator 连接；查询文本与账号无关。
    // 建表（like verification）会在事务期间对真表 verification 持有 AccessShareLock，
    // 同时跑迁移（需要更强的表锁）会被挡住，直到本用例回滚。
    const { db, queries } = recordingDb({ max: 1, migrator: true })
    const kv = { delete: vi.fn(async () => Promise.reject(new Error('read only'))) }
    // 真表中一个未过期的清单：调用期间必须未被读取处理、未被加锁，回滚后必须仍在
    const id = newId()
    await db.$client`insert into verification (id,identifier,value,expires_at,created_at,updated_at)
      values (${id},${DELETION_CLEANUP_PREFIX + id},'["fixture"]',now()+interval '1 hour',now(),now())`
    const other = app().db
    let survived = 0
    await db.$client`begin`
    try {
      await db.$client`create temp table verification (like verification including all) on commit drop`
      const expiredId = newId()
      await db.$client`insert into verification (id,identifier,value,expires_at,created_at,updated_at)
        values (${expiredId},${DELETION_CLEANUP_PREFIX + expiredId},'[]',now()-interval '1 minute',now(),now())`
      queries.length = 0
      // cleanup-scope: unscoped-ok 只作用于回滚的事务内的临时表，缓存删除全部失败，不改动、不锁住任何真实行
      expect(await retryDeletionCleanup(db, kv)).toMatchObject({ completed: 0, failed: 0 })
      // 过期删除落在临时表：临时表里的过期清单已被删除
      expect(await db.$client`select id from verification`).toHaveLength(0)
      // 真表的清单没有被当作待重试清单处理
      expect(kv.delete).not.toHaveBeenCalled()
      // 事务仍未结束：另一个连接能立即锁住真表中的清单，说明这次调用没有锁住它
      expect(
        await other.$client`select id from verification where id=${id} for update nowait`,
      ).toHaveLength(1)
      // 本连接对真表只持有建临时表取得的 AccessShareLock：任何对真表行加锁的查询（含过期行）
      // 都会多出 RowShareLock / RowExclusiveLock
      expect(
        await db.$client`select mode from pg_locks
          where pid=pg_backend_pid() and relation='public.verification'::regclass`,
      ).toEqual([{ mode: 'AccessShareLock' }])
    } finally {
      // 先回滚，再清理真表夹具，最后关闭连接：断言失败时也不留下测试记录
      await db.$client`rollback`
      survived = (await db.$client`select id from verification where id=${id}`).length
      await db.$client`delete from verification where id=${id}`
      await db.$client.end()
    }
    expect(survived).toBe(1)
    const [expired, live] = retryCandidates(queries)
    expect(expired.query).toBe(RETRY_EXPIRED)
    // postgres.js 把数字参数序列化为文本
    expect(expired.params).toEqual([
      `${DELETION_CLEANUP_PREFIX}%`,
      BULK_JOB_TIME_FLOOR.toISOString(),
      String(DELETION_CLEANUP_CAP),
    ])
    expect(live.query).toBe(RETRY_LIVE)
    expect(live.params).toEqual([`${DELETION_CLEANUP_PREFIX}%`, expect.any(String)])
  })

  it('deletion credential manifests: manifestIds only narrows candidates; other manifests and keys are untouched', async () => {
    await withShadowVerification(async (db, queries) => {
      const manifest = async (expiresIn: string, key: string) => {
        const id = newId()
        await db.$client`insert into verification (id,identifier,value,expires_at,created_at,updated_at)
          values (${id},${DELETION_CLEANUP_PREFIX + id},${JSON.stringify([key])},now()+${expiresIn}::interval,now(),now())`
        return id
      }
      const ids = {
        expiredIn: await manifest('-1 minute', 'k-expired-in'),
        expiredOut: await manifest('-1 minute', 'k-expired-out'),
        liveIn: await manifest('1 hour', 'k-live-in'),
        liveOut: await manifest('1 hour', 'k-live-out'),
      }
      const exists = async (id: string) =>
        (await db.$client`select id from verification where id=${id}`).length === 1
      const kv = { delete: vi.fn(async (_key: string) => {}) }
      const manifestIds = [ids.expiredIn, ids.liveIn]
      expect(await retryDeletionCleanup(db, kv, { manifestIds })).toMatchObject({
        completed: 1,
        failed: 0,
      })
      // 收窄后两条查询各多一个 id 条件，其余文本不变
      const [expired, live] = retryCandidates(queries)
      expect(expired.query).toBe(`
    delete from verification where id in (select id from verification
      where identifier like $1 and expires_at>=$2 and expires_at<=now() and id in ($3,$4)
      order by expires_at, id limit $5)
    returning id`)
      expect(expired.params.slice(2, 4)).toEqual(manifestIds)
      expect(live.query).toBe(`
    select id,value from verification where identifier like $1 and expires_at>now() and id in ($2,$3)
    order by expires_at, id limit $4`)
      expect(live.params.slice(1, 3)).toEqual(manifestIds)
      // 缓存删除与过期删除只针对范围内的清单
      expect(kv.delete.mock.calls).toEqual([['auth:k-live-in']])
      expect(await exists(ids.expiredIn)).toBe(false)
      expect(await exists(ids.liveIn)).toBe(false)
      expect(await exists(ids.expiredOut)).toBe(true)
      expect(await exists(ids.liveOut)).toBe(true)
      // 空范围不选任何清单
      expect(await retryDeletionCleanup(db, kv, { manifestIds: [] })).toMatchObject({
        completed: 0,
        failed: 0,
      })
      const [emptyExpired, emptyLive] = retryCandidates(queries)
      expect(emptyExpired.query).toContain('now() and false\n')
      expect(emptyLive.query).toContain('now() and false\n')
      expect(kv.delete).toHaveBeenCalledTimes(1)
    })
  })
})
