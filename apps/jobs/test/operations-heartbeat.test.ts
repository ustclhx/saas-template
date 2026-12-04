import { env } from 'cloudflare:workers'
import { createDb } from '@saas/db'
import { newId } from '@saas/shared'
import { afterAll, expect, it } from 'vitest'
import { operationsDeliveryStats } from '../src/cron/operations-heartbeat.ts'

// 统计口径是全库计数：其他用例也可能写审计或死信，这里按插入前后的差值断言。
const db = createDb(env.HYPERDRIVE)
const migrator = createDb(env.HYPERDRIVE_MIGRATOR).$client
const marker = `heartbeat-test-${newId()}`
const queue = `cloudflare:${marker}`
const messages = [newId(), newId(), newId(), newId()]

afterAll(async () => {
  await migrator`delete from audit_log where target_id like ${`%${marker}%`}`
  await migrator`delete from job_engine.dead_letter where message_id in ${migrator(messages)}`
  await migrator`delete from job_engine.message where id in ${migrator(messages)}`
  await migrator`delete from job_engine.queue where name = ${queue}`
})

it('counts deliveries and operations dead letters of the last 24 hours, and all stored dead letters', async () => {
  const before = await operationsDeliveryStats(db)
  const sql = migrator
  // 送达：24 小时内两个渠道各一次计 2；30 小时前的不计入 24 小时，但仍可能是最近一次送达之前的记录
  for (const [action, age] of [
    ['operations.sent.webhook', '1 hour'],
    ['operations.sent.telegram', '2 hours'],
    ['operations.sent.discord', '30 hours'],
    // 不是送达标记的审计不计
    ['setting.updated', '1 hour'],
  ] as const)
    await sql`insert into audit_log (id,action,target_type,target_id,created_at)
      values (${newId()},${action},'operations_event',${`${marker}:${action}`},now() - ${age}::interval)`
  // 心跳自己的送达（刚刚发出）不计入送达数，也不能把「最近送达」拉到现在：
  // 否则渠道断了一天、刚恢复那天看不出中断
  await sql`insert into audit_log (id,action,target_type,target_id,created_at)
    values (${newId()},'operations.sent.webhook','operations_event',${`ops.heartbeat:${marker}`},now())`
  await sql`insert into job_engine.queue (name,policy) values (${queue},'{}')`
  // 死信：24 小时内的运营通知计入失败数；非运营通知只计入死信总数；30 小时前的运营通知不计入失败数
  for (const [index, body, age] of [
    [0, { body: { v: 1, operations: [{ event: 'ops.heartbeat', sourceId: marker }] } }, '1 hour'],
    [1, { body: { v: 1, deliveryId: marker } }, '1 hour'],
    [
      2,
      { body: { v: 1, operations: [{ event: 'webhook.failed', sourceId: marker }] } },
      '30 hours',
    ],
    // 自托管任务引擎直接存原消息（没有 body.body 包装），同样计入失败数
    [3, { v: 1, operations: [{ event: 'ops.heartbeat', sourceId: marker }] }, '1 hour'],
  ] as const) {
    const id = messages[index] as string
    await sql`insert into job_engine.message (id,queue,body,state,attempts)
      values (${id},${queue},${JSON.stringify(body)}::jsonb,'dead',6)`
    await sql`insert into job_engine.dead_letter (message_id,queue,attempts,code,retryable,created_at)
      values (${id},${marker},6,'TEST',0,now() - ${age}::interval)`
  }
  const after = await operationsDeliveryStats(db)
  expect(after.delivered24h - before.delivered24h).toBe(2)
  expect(after.failed24h - before.failed24h).toBe(2)
  expect(after.deadLetters - before.deadLetters).toBe(4)
  // 最近一次告警送达是 1 小时前那条，不是刚发出的心跳
  const last = Date.parse(after.lastDeliveredAt ?? '')
  expect(last).toBeGreaterThan(Date.now() - 2 * 3_600_000)
  expect(last).toBeLessThan(Date.now() - 30 * 60_000)
})

it('excludes the heartbeat’s own deliveries from delivered24h and lastDeliveredAt', async () => {
  // 审查复验用例：只写一条 23 小时 59 分钟前的成功心跳，两项成功指标都不能变
  const before = await operationsDeliveryStats(db)
  for (const action of ['operations.sent.webhook', 'operations.sent.telegram'])
    await migrator`insert into audit_log (id,action,target_type,target_id,created_at)
      values (${newId()},${action},'operations_event',${`ops.heartbeat:heartbeat:${marker}`},now() - interval '23 hours 59 minutes')`
  const after = await operationsDeliveryStats(db)
  expect(after.delivered24h).toBe(before.delivered24h)
  expect(after.lastDeliveredAt).toBe(before.lastDeliveredAt)
})
