import { env } from 'cloudflare:workers'
import { createDb, file, member, organization, scoped, user } from '@saas/db'
import { newId } from '@saas/shared'
import { BULK_JOB_TIME_FLOOR } from '@saas/shared/bulk-job'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCloudflareStorage, FILES_BUCKETS, type StorageEnv } from '../src/cloudflare/index.ts'
import {
  cleanupFiles,
  completeUpload,
  createFileShare,
  declareUpload,
  FILES_CLEANUP_WORKSPACE_CAP,
  getFileDownload,
  getSharedFileDownload,
  getStorageUsage,
  MAX_UPLOAD_BYTES,
  revokeFileShare,
} from '../src/index.ts'

declare module 'cloudflare:workers' {
  namespace Cloudflare {
    interface Env {
      HYPERDRIVE: Hyperdrive
      FILES: R2Bucket
    }
  }
}

const db = createDb(env.HYPERDRIVE)
const storageEnv = {
  FILES: env.FILES,
  R2_ACCOUNT_ID: '00000000000000000000000000000000',
  R2_FILES_BUCKET: FILES_BUCKETS[0],
  R2_ACCESS_KEY_ID: 'test-access-key',
  R2_SECRET_ACCESS_KEY: 'test-secret-key',
} satisfies StorageEnv
const storage = createCloudflareStorage(storageEnv)
let ws: string
let otherWs: string
let userId: string
let objectKeys: string[]
beforeEach(async () => {
  ws = newId()
  otherWs = newId()
  userId = newId()
  objectKeys = []
  await db.insert(user).values({ id: userId, name: 'Storage', email: `${userId}@example.test` })
  await db.insert(organization).values([
    { id: ws, name: 'Storage', slug: ws },
    { id: otherWs, name: 'Other', slug: otherWs },
  ])
  await db.insert(member).values({ id: newId(), organizationId: ws, userId, role: 'owner' })
})
afterEach(async () => {
  await storageEnv.FILES.delete(objectKeys)
  await db.delete(file).where(inArray(file.workspaceId, [ws, otherWs]))
  await db.delete(member).where(inArray(member.organizationId, [ws, otherWs]))
  await db.delete(organization).where(inArray(organization.id, [ws, otherWs]))
  await db.delete(user).where(eq(user.id, userId))
})
afterAll(() => db.$client.end())

async function upload(size: number, actualSize = size, mime = 'image/png') {
  const declaration = await declareUpload(db, storage, { workspaceId: ws, userId, mime, size })
  const row = await scoped(db, ws).findById(file, declaration.fileId)
  objectKeys.push(row.r2Key)
  await storageEnv.FILES.put(row.r2Key, new Uint8Array(actualSize), {
    httpMetadata: { contentType: mime },
  })
  return row
}
async function fixture(options: {
  workspaceId?: string
  size?: number
  status?: 'pending' | 'ready'
  createdAt?: Date
  deletedAt?: Date
}) {
  const id = newId()
  const workspaceId = options.workspaceId ?? ws
  const r2Key = `ws/${workspaceId}/${id}`
  objectKeys.push(r2Key)
  await storageEnv.FILES.put(r2Key, 'fixture', { httpMetadata: { contentType: 'image/png' } })
  await scoped(db, workspaceId).insert(file, {
    id,
    r2Key,
    userId,
    mime: 'image/png',
    purpose: 'upload',
    status: 'ready',
    size: 7,
    ...options,
  })
  return { id, r2Key }
}

describe('upload confirmation and quota', () => {
  it('rejects disallowed types, oversized declarations and exhausted quota before inserting pending files', async () => {
    const input = { workspaceId: ws, userId, mime: 'image/png', size: 1 }
    await expect(declareUpload(db, storage, { ...input, mime: 'text/html' })).rejects.toMatchObject(
      { code: 'FILE_TYPE_NOT_ALLOWED' },
    )
    await expect(
      declareUpload(db, storage, { ...input, size: MAX_UPLOAD_BYTES + 1 }),
    ).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    await fixture({ size: 5 * 1024 ** 3 })
    await expect(declareUpload(db, storage, input)).rejects.toMatchObject({
      code: 'UPGRADE_REQUIRED',
    })
    expect(await scoped(db, ws).count(file, eq(file.status, 'pending'))).toBe(0)
  })

  it('deletes an object larger than its declaration and leaves it inaccessible and outside quota', async () => {
    const row = await upload(100, 200)
    await expect(
      completeUpload(db, storage, { workspaceId: ws, fileId: row.id }),
    ).rejects.toMatchObject({ code: 'UPLOAD_MISMATCH' })
    expect(await storageEnv.FILES.head(row.r2Key)).toBeNull()
    expect((await scoped(db, ws).findById(file, row.id)).deletedAt).not.toBeNull()
    expect(await getStorageUsage(db, ws)).toBe(0)
    await expect(
      getFileDownload(db, storage, { workspaceId: ws, fileId: row.id }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it.each(['text/html', null])(
    'deletes an object whose stored MIME is %s rather than its declaration',
    async (mime) => {
      const row = await upload(2)
      await storageEnv.FILES.put(row.r2Key, new Uint8Array(2), {
        ...(mime ? { httpMetadata: { contentType: mime } } : {}),
      })
      await expect(
        completeUpload(db, storage, { workspaceId: ws, fileId: row.id }),
      ).rejects.toMatchObject({ code: 'UPLOAD_MISMATCH' })
      expect(await storageEnv.FILES.head(row.r2Key)).toBeNull()
    },
  )

  it('serializes simultaneous confirmations so only one can consume the remaining quota', async () => {
    await fixture({ size: 5 * 1024 ** 3 - 3 })
    const rows = await Promise.all([upload(2), upload(2)])
    const results = await Promise.allSettled(
      rows.map((row) => completeUpload(db, storage, { workspaceId: ws, fileId: row.id })),
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: 'UPGRADE_REQUIRED' }) }),
    ])
    expect(await getStorageUsage(db, ws)).toBe(5 * 1024 ** 3 - 1)
    const successful = results.find((result) => result.status === 'fulfilled')
    if (successful?.status !== 'fulfilled') throw new Error('Expected a confirmed upload')
    expect(
      await completeUpload(db, storage, { workspaceId: ws, fileId: successful.value.id }),
    ).toEqual(successful.value)
  })
})

describe('file access and sharing', () => {
  it('streams an object range with its returned length and HTTP ETag', async () => {
    const row = await fixture({})
    const partial = await storage.read?.(row.r2Key, { offset: 2, length: 3 })
    if (!partial) throw new Error('Expected a readable object range')
    expect(partial).toMatchObject({
      size: 3,
      etag: (await storageEnv.FILES.head(row.r2Key))?.httpEtag,
    })
    expect(await new Response(partial.body).text()).toBe('xtu')
  })

  it('hides pending and cross-workspace files, permits ready downloads, and revokes a public token immediately', async () => {
    const row = await upload(2)
    await expect(
      getFileDownload(db, storage, { workspaceId: ws, fileId: row.id }),
    ).rejects.toMatchObject({ status: 404 })
    await completeUpload(db, storage, { workspaceId: ws, fileId: row.id })
    await expect(
      getFileDownload(db, storage, { workspaceId: otherWs, fileId: row.id }),
    ).rejects.toMatchObject({ status: 404 })
    expect(
      new URL(
        await getFileDownload(db, storage, { workspaceId: ws, fileId: row.id }),
      ).searchParams.get('X-Amz-Expires'),
    ).toBe('300')
    await expect(
      createFileShare(db, { workspaceId: ws, userId: newId(), fileId: row.id }),
    ).rejects.toMatchObject({ status: 404 })
    const token = await createFileShare(db, { workspaceId: ws, userId, fileId: row.id })
    expect(await getSharedFileDownload(db, storage, token)).toContain(row.id)
    await revokeFileShare(db, { workspaceId: ws, userId, fileId: row.id })
    await expect(getSharedFileDownload(db, storage, token)).rejects.toMatchObject({ status: 404 })
    expect(await createFileShare(db, { workspaceId: ws, userId, fileId: row.id })).not.toBe(token)
  })
})

describe('file cleanup', () => {
  it('removes abandoned uploads and retained deleted-workspace files, preserving fresh pending and active ready files', async () => {
    const now = new Date()
    const old = await fixture({ status: 'pending', createdAt: new Date(now.getTime() - 3_600_001) })
    const fresh = await fixture({ status: 'pending' })
    const ready = await fixture({})
    await db
      .update(organization)
      .set({ deletedAt: new Date(now.getTime() - 31 * 86_400_000) })
      .where(eq(organization.id, otherWs))
    const expired = await fixture({ workspaceId: otherWs })
    // 并行测试文件共用一个库：只处理本用例的两个空间
    expect(
      await cleanupFiles(db, storageEnv.FILES, { now, workspaceIds: [ws, otherWs] }),
    ).toMatchObject({
      deleted: 2,
      failed: 0,
    })
    for (const row of [old, expired]) {
      expect(await storageEnv.FILES.head(row.r2Key)).toBeNull()
      expect(await db.select().from(file).where(eq(file.id, row.id))).toHaveLength(0)
    }
    for (const row of [fresh, ready]) expect(await storageEnv.FILES.head(row.r2Key)).not.toBeNull()
  })

  it('keeps the database retry anchor when R2 deletion fails and succeeds on the next run', async () => {
    const row = await fixture({ status: 'pending', createdAt: new Date(Date.now() - 3_600_001) })
    const fail = { delete: vi.fn().mockRejectedValue(new Error('object delete failed')) }
    expect(await cleanupFiles(db, fail, { workspaceIds: [ws] })).toMatchObject({
      deleted: 0,
      failed: 1,
    })
    expect(await scoped(db, ws).findById(file, row.id)).toBeDefined()
    expect(await storageEnv.FILES.head(row.r2Key)).not.toBeNull()
    expect(await cleanupFiles(db, storageEnv.FILES, { workspaceIds: [ws] })).toMatchObject({
      deleted: 1,
      failed: 0,
    })
    expect(await storageEnv.FILES.head(row.r2Key)).toBeNull()
  })
})

describe('file cleanup safeguards (add-ops-safeguards 1.2)', () => {
  const extra: string[] = []
  async function deletedWorkspace(deletedAt: Date) {
    const id = newId()
    extra.push(id)
    await db.insert(organization).values({ id, name: 'Expired', slug: id, deletedAt })
    return id
  }
  const exists = async (row: { id: string }) =>
    (await db.select({ id: file.id }).from(file).where(eq(file.id, row.id))).length > 0
  afterEach(async () => {
    await db.delete(file).where(inArray(file.workspaceId, extra))
    await db.delete(organization).where(inArray(organization.id, extra))
    extra.length = 0
  })

  it('caps workspaces and objects per round, oldest due first, leaving the rest for later rounds', async () => {
    const oldest = await deletedWorkspace(new Date('2024-02-01T00:00:00Z'))
    const middle = await deletedWorkspace(new Date('2024-03-01T00:00:00Z'))
    const newest = await deletedWorkspace(new Date('2024-04-01T00:00:00Z'))
    const files = {
      oldest: [await fixture({ workspaceId: oldest }), await fixture({ workspaceId: oldest })],
      middle: [await fixture({ workspaceId: middle })],
      newest: [await fixture({ workspaceId: newest })],
    }
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      // 每轮 2 个空间：最早到期的两个空间先处理（范围内排序，不依赖库中有没有更早的遗留数据）
      const workspaceIds = [oldest, middle, newest]
      const first = await cleanupFiles(db, storageEnv.FILES, { workspaceCap: 2, workspaceIds })
      expect(first.guard).toMatchObject({ capReached: true, tripped: [] })
      for (const row of [...files.oldest, ...files.middle]) expect(await exists(row)).toBe(false)
      for (const row of files.newest) expect(await exists(row)).toBe(true)
      await cleanupFiles(db, storageEnv.FILES, { workspaceCap: 2, workspaceIds })
      for (const row of files.newest) expect(await exists(row)).toBe(false)
      // 对象上限：一个空间 3 个文件、每轮 2 个对象
      const big = await deletedWorkspace(new Date('2024-02-15T00:00:00Z'))
      const rows = [
        await fixture({ workspaceId: big, createdAt: new Date('2025-01-01T00:00:00Z') }),
        await fixture({ workspaceId: big, createdAt: new Date('2025-01-02T00:00:00Z') }),
        await fixture({ workspaceId: big, createdAt: new Date('2025-01-03T00:00:00Z') }),
      ]
      const capped = await cleanupFiles(db, storageEnv.FILES, { objectCap: 2, workspaceIds: [big] })
      expect(capped).toMatchObject({ deleted: 2, guard: { processed: 2, capReached: true } })
      expect(await Promise.all(rows.map(exists))).toEqual([false, false, true])
      await cleanupFiles(db, storageEnv.FILES, { objectCap: 2, workspaceIds: [big] })
      expect(await exists(rows[2] as { id: string })).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  it('never deletes files of a workspace whose deletion time is before the floor and reports the rows', async () => {
    const corrupted = await deletedWorkspace(new Date(0))
    const normal = await deletedWorkspace(new Date('2024-05-01T00:00:00Z'))
    const kept = await fixture({ workspaceId: corrupted })
    const removed = await fixture({ workspaceId: normal })
    const result = await cleanupFiles(db, storageEnv.FILES, { workspaceIds: [corrupted, normal] })
    // 区间外探测按设计统计全库：并行用例或遗留数据也可能带来删除时间早于下限的空间，只要求至少有本用例这 1 个
    const outOfRange = result.guard.tripped.find(({ reason }) => reason === 'rows-out-of-range')
    expect(outOfRange?.count).toBeGreaterThanOrEqual(1)
    expect(await exists(kept)).toBe(true)
    expect(await storageEnv.FILES.head(kept.r2Key)).not.toBeNull()
    expect(await exists(removed)).toBe(false)
  })

  /** 记录每条发出 SQL 的客户端（postgres.js 的 debug 回调），只取候选空间查询 */
  function recordingDb() {
    const queries: { query: string; params: unknown[] }[] = []
    const recording = createDb(env.HYPERDRIVE, {
      debug: (_connection, query, params) => queries.push({ query, params }),
    })
    const candidates = () => {
      const found = queries.filter((q) => q.query.includes('select f.workspace_id from file f'))
      queries.length = 0
      expect(found).toHaveLength(1)
      return found[0] as { query: string; params: unknown[] }
    }
    return { db: recording, candidates }
  }
  // 生产 cron 不传 workspaceIds：候选查询须与加入该选项前逐字相同（文本取自加入前的实现）
  const UNSCOPED_CANDIDATES = `
    select f.workspace_id from file f join organization o on o.id=f.workspace_id
    where not exists(select 1 from studio_work w where w.file_id=f.id) and (
      (f.status='pending' and f.created_at>=$1 and f.created_at<$2)
      or (o.deleted_at>=$3 and o.deleted_at<=$4)
      or (f.purpose='ai_output' and f.status='ready' and f.deleted_at>=$5 and f.deleted_at<=$6)
    )
    group by f.workspace_id
    order by min(case
      when o.deleted_at>=$7 and o.deleted_at<=$8 then o.deleted_at+$9*interval '1 millisecond'
      when f.status='pending' then f.created_at+$10*interval '1 millisecond'
      else f.deleted_at end), f.workspace_id
    limit $11`

  it('without workspaceIds the candidate query text and parameters are unchanged and nothing is deleted', async () => {
    const { db: recording, candidates } = recordingDb()
    try {
      const bucket = { delete: vi.fn() }
      // 对象上限 0：只执行探测与候选查询，循环开始即退出，不会动到并行用例的数据
      // cleanup-scope: unscoped-ok 对象上限为 0，不读取也不删除任何文件
      expect(await cleanupFiles(recording, bucket, { objectCap: 0 })).toMatchObject({
        deleted: 0,
        failed: 0,
      })
      const unscoped = candidates()
      expect(unscoped.query).toBe(UNSCOPED_CANDIDATES)
      const floor = BULK_JOB_TIME_FLOOR.toISOString()
      const [, pending, , retained, , now] = unscoped.params
      // postgres.js 把数字参数序列化为文本
      expect(unscoped.params).toEqual([
        floor,
        pending,
        floor,
        retained,
        floor,
        now,
        floor,
        retained,
        String(30 * 86_400_000),
        String(3_600_000),
        String(FILES_CLEANUP_WORKSPACE_CAP),
      ])
      expect(bucket.delete).not.toHaveBeenCalled()
    } finally {
      await recording.$client.end()
    }
  })

  it('workspaceIds only narrows candidates: storage deletes stay inside the scope', async () => {
    const { db: recording, candidates } = recordingDb()
    try {
      // 范围外的空间到期更早，不限范围时会排在第一位
      const outside = await deletedWorkspace(new Date('2024-01-01T00:00:00Z'))
      const inside = await deletedWorkspace(new Date('2024-02-01T00:00:00Z'))
      const outsideRow = await fixture({ workspaceId: outside })
      const insideRow = await fixture({ workspaceId: inside })
      const bucket = { delete: vi.fn((key: string) => storageEnv.FILES.delete(key)) }
      expect(await cleanupFiles(recording, bucket, { workspaceIds: [inside] })).toMatchObject({
        deleted: 1,
        failed: 0,
      })
      // 收窄后只多一个空间条件，其余文本不变、后续参数顺延一位
      const scoped = candidates()
      expect(scoped.query).toBe(
        UNSCOPED_CANDIDATES.replace(
          /\$(\d+)/g,
          (_, n) => `$${Number(n) >= 7 ? Number(n) + 1 : n}`,
        ).replace(')\n    group by', ') and f.workspace_id in ($7)\n    group by'),
      )
      expect(scoped.params[6]).toBe(inside)
      expect(scoped.params).toHaveLength(12)
      // 对象删除只针对候选集：范围外的记录与对象都还在
      expect(bucket.delete.mock.calls).toEqual([[insideRow.r2Key]])
      expect(await exists(insideRow)).toBe(false)
      expect(await exists(outsideRow)).toBe(true)
      expect(await storageEnv.FILES.head(outsideRow.r2Key)).not.toBeNull()
      // 空范围不选任何空间
      expect(await cleanupFiles(recording, bucket, { workspaceIds: [] })).toMatchObject({
        deleted: 0,
        failed: 0,
      })
      expect(candidates().query).toContain(') and false\n    group by')
      expect(bucket.delete).toHaveBeenCalledTimes(1)
      expect(await exists(outsideRow)).toBe(true)
    } finally {
      await recording.$client.end()
    }
  })

  it.each([
    ['workspace retention replaced by 0', { workspaceRetentionDays: 0 }, 'retention-too-short'],
    ['pending retention replaced by 0', { pendingRetentionMs: 0 }, 'retention-too-short'],
    ['seconds mistaken for milliseconds', { workspaceRetentionDays: 1e7 }, 'cutoff-before-floor'],
    ['app clock 10 minutes ahead', { now: new Date(Date.now() + 600_000) }, 'clock-skew'],
  ] as const)('skips the whole round when %s', async (_, options, reason) => {
    const expired = await deletedWorkspace(new Date('2024-05-01T00:00:00Z'))
    const rows = [
      await fixture({ workspaceId: expired }),
      await fixture({ status: 'pending', createdAt: new Date(Date.now() - 2 * 3_600_000) }),
    ]
    const bucket = { delete: vi.fn() }
    expect(await cleanupFiles(db, bucket, { ...options, workspaceIds: [expired, ws] })).toEqual({
      deleted: 0,
      failed: 0,
      guard: { processed: 0, capReached: false, tripped: [{ reason }] },
    })
    expect(bucket.delete).not.toHaveBeenCalled()
    for (const row of rows) expect(await exists(row)).toBe(true)
  })
})
