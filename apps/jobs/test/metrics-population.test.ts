// 统计里算哪些人（exclude-test-accounts-from-metrics）：测试账号与管理员不计入、数据归属的混合情况、
// 不计入名单变化后按摘要补算，以及三条验收。日期选在 2007 年：名单是全库的，这里改标记只让注册日以后的
// 摘要变化，选在其他测试文件的汇总日之后，并行运行时不让它们的行过期。
import { env } from 'cloudflare:workers'
import {
  countedUser,
  createDb,
  excludedUsers,
  isCountedUser,
  METRICS_VERSION,
  user,
  userAttribution,
} from '@saas/db'
import { newId } from '@saas/shared'
import { and, count, eq, gte, inArray, lt } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  backfillDailyMetrics,
  METRICS_BACKFILL_CAP,
  refreshCohortRetention,
  runMetricsDailyRound,
} from '../src/cron/metrics-daily.ts'

const db = createDb(env.HYPERDRIVE)
const sql = db.$client
const at = (day: string, hour = 12) => `${day}T${String(hour).padStart(2, '0')}:00:00Z`
const REG = '2007-03-01'
const X = '2007-03-10'
// 汇总日：REG 与 X 落在 35 天整段重算以外、90 天补算窗口以内
const S = '2007-05-20'
const BEFORE = '2007-02-25'

const users = {
  r1: newId(), // 真实用户，RT 团队所有者
  r2: newId(), // 真实用户，测试账号团队 TT 的成员
  t: newId(), // 测试账号，TT 所有者、RT 成员、MO 最早的所有者
  a: newId(), // 管理员（逗号角色列表）
  d: newId(), // 已注销的测试账号
}
const spaces = { tt: newId(), rt: newId(), mo: newId() }
const personal = [users.r1, users.r2, users.t, users.a, users.d]
const allSpaces = [...personal, ...Object.values(spaces)]
const planId = newId()
const priceId = newId()
const subs = { tt: newId(), rt: newId() }
const purchases = { byT: newId(), byR1: newId() }

beforeAll(async () => {
  for (const [id, email, role, testAccount] of [
    [users.r1, `${users.r1}@pop-real.io`, 'user', false],
    [users.r2, `${users.r2}@pop-real.io`, 'user', false],
    [users.t, `${users.t}@pop-real.io`, 'user', true],
    [users.a, `${users.a}@pop-real.io`, 'user, admin', false],
    [users.d, `deleted+${users.d}@invalid`, 'user', true],
  ] as const)
    await sql`insert into "user" (id,name,email,role,test_account,created_at) values (${id},'Pop',${email},${role},${testAccount},${at(REG)})`
  for (const id of personal) {
    await sql`insert into organization (id,name,slug,is_personal,created_at) values (${id},'Pop',${id},true,${at(REG)})`
    // 已注销账号的个人空间没有成员行，按空间 ID 认出所有者
    if (id !== users.d)
      await sql`insert into member (id,organization_id,user_id,role) values (${newId()},${id},${id},'owner')`
  }
  for (const id of Object.values(spaces))
    await sql`insert into organization (id,name,slug,created_at) values (${id},'Pop',${id},${at(REG)})`
  for (const [space, member, role, joined] of [
    [spaces.tt, users.t, 'owner', 1],
    [spaces.tt, users.r2, 'member', 2],
    [spaces.rt, users.r1, 'owner', 1],
    [spaces.rt, users.t, 'member', 2],
    [spaces.mo, users.t, 'owner', 1],
    [spaces.mo, users.r1, 'owner', 2],
  ] as const)
    await sql`insert into member (id,organization_id,user_id,role,created_at) values (${newId()},${space},${member},${role},${at(REG, joined)})`

  await sql`insert into plan (id,key,name,type,credits,features) values (${planId},${planId},'Pop','subscription',100,'{}')`
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency) values (${priceId},${planId},'stripe',${priceId},'month',1000,'usd')`
  for (const [id, space] of [
    [subs.tt, spaces.tt],
    [subs.rt, spaces.rt],
  ] as const)
    await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,current_period_start,current_period_end,last_event_at,created_at)
      values (${id},${space},${planId},${priceId},'stripe',${id},'canceled',${at(REG)},${at('2007-04-01')},${at(REG)},${at(REG)})`
  for (const [id, space, buyer] of [
    [purchases.byT, spaces.rt, users.t],
    [purchases.byR1, spaces.rt, users.r1],
  ] as const)
    await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency)
      values (${id},${space},${buyer},${planId},${priceId},'stripe',${id},'paid',1000,'usd')`
  // 订阅按代表所有者：TT（测试账号）不计 2000，RT 计 3000；一次性按下单人：T 不计 400，R1 计 500
  for (const [space, kind, purchase, subscription, amount] of [
    [spaces.tt, 'initial', null, subs.tt, 2000],
    [spaces.rt, 'initial', null, subs.rt, 3000],
    [spaces.rt, 'one_time', purchases.byT, null, 400],
    [spaces.rt, 'one_time', purchases.byR1, null, 500],
  ] as const) {
    const id = newId()
    await sql`insert into payment (id,workspace_id,provider,provider_payment_id,kind,purchase_id,subscription_id,amount,currency,refunded_amount,status,paid_at)
      values (${id},${space},'stripe',${id},${kind},${purchase},${subscription},${amount},'usd',0,'succeeded',${at(X)})`
  }
  // 积分：有用户的按用户，只有空间的按代表所有者；管理员给自己个人空间发的不计，给真实用户发的计入
  for (const [space, member, type, delta, refType] of [
    [spaces.rt, users.t, 'consume', -5, null],
    [spaces.tt, users.r2, 'consume', -7, null],
    [spaces.tt, null, 'grant', 100, 'purchase'],
    [spaces.rt, null, 'grant', 50, 'purchase'],
    [spaces.mo, null, 'grant', 30, 'purchase'],
    [users.a, null, 'adjust', 1000, 'admin'],
    [users.r1, null, 'adjust', 20, 'admin'],
    [users.d, null, 'grant', 9, 'daily'],
    [users.r1, null, 'grant', 3, 'daily'],
  ] as const)
    await sql`insert into credit_ledger (id,workspace_id,user_id,type,delta,ref_type,created_at) values (${newId()},${space},${member},${type},${delta},${refType},${at(X)})`
  // 生成：真实成员在测试团队里生成计入，测试成员在真实团队里生成不计
  for (const [space, member] of [
    [spaces.tt, users.r2],
    [spaces.rt, users.t],
    [users.a, users.a],
  ] as const)
    await sql`insert into ai_task (id,workspace_id,user_id,kind,model_key,pricing,status,input,provider,provider_request_key,deadline_at,created_at,updated_at,finished_at)
      values (${newId()},${space},${member},'image','m','{}'::jsonb,'succeeded','{}'::jsonb,'p',${newId()},${at('2007-06-30')},${at(X)},${at(X)},${at(X)})`
  for (const [id, member] of [
    [users.r1, 'pop-a.example-site.io'],
    [users.r2, 'pop-b.example-site.io'],
    [users.t, 'pop-a.example-site.io'],
  ] as const)
    await sql`insert into user_attribution (user_id,source,landing_path,first_seen_at,signup_host) values (${id},'direct','/',${at(REG)},${member})`
})

afterAll(async () => {
  const admin = createDb(env.HYPERDRIVE_MIGRATOR).$client
  await admin`delete from metrics_daily where day >= '2007-01-01' and day < '2008-01-01'`
  await admin`delete from metrics_cohort_weekly where cohort_week >= '2007-01-01' and cohort_week < '2008-01-01'`
  await admin`delete from ai_task where workspace_id in ${admin(allSpaces)}`
  await admin`delete from credit_ledger where workspace_id in ${admin(allSpaces)}`
  await admin`delete from payment where workspace_id in ${admin(allSpaces)}`
  await admin`delete from purchase where workspace_id in ${admin(allSpaces)}`
  await admin`delete from subscription where workspace_id in ${admin(allSpaces)}`
  await admin`delete from plan_price where plan_id=${planId}`
  await admin`delete from plan where id=${planId}`
  await admin`delete from member where organization_id in ${admin(allSpaces)}`
  await admin`delete from organization where id in ${admin(allSpaces)}`
  await admin`delete from user_attribution where user_id in ${admin(Object.values(users))}`
  await admin`delete from "user" where id in ${admin(Object.values(users))}`
  await db.close()
})

const row = async (day: string) => (await sql`select * from metrics_daily where day=${day}`)[0]
const ledgerAndOrders = async () =>
  (
    await sql<{ n: number }[]>`select (select count(*) from credit_ledger where workspace_id in ${sql(allSpaces)})
      + (select count(*) from payment where workspace_id in ${sql(allSpaces)})
      + (select count(*) from purchase where workspace_id in ${sql(allSpaces)}) as n`
  )[0]?.n
async function settle(day: string) {
  await runMetricsDailyRound(db, day)
  while ((await backfillDailyMetrics(db, day)) > 0);
}

describe('共用判定', () => {
  it('内存、postgres.js 与 Drizzle 三种写法对同一组账号结果一致', async () => {
    const ids = Object.values(users)
    const rows = await db
      .select({ id: user.id, role: user.role, testAccount: user.testAccount })
      .from(user)
      .where(inArray(user.id, ids))
    const inMemory = rows.filter((entry) => isCountedUser(entry)).map((entry) => entry.id)
    const drizzle = (
      await db
        .select({ id: user.id })
        .from(user)
        .where(and(inArray(user.id, ids), countedUser()))
    ).map((entry) => entry.id)
    const excluded = new Set(
      (await sql<{ id: string }[]>`${excludedUsers(sql)}`).map((entry) => entry.id),
    )
    const fromSql = ids.filter((id) => !excluded.has(id))
    expect(inMemory.sort()).toEqual([users.r1, users.r2].sort())
    expect(drizzle.sort()).toEqual(inMemory)
    expect(fromSql.sort()).toEqual(inMemory)
  })
})

describe('归属与剔除', { timeout: 120_000 }, () => {
  it('混合团队、多个所有者、管理员发放与已注销账号按归属规则计入', async () => {
    const before = await ledgerAndOrders()
    await settle(S)
    const reg = await row(REG)
    const prev = await row(addDays(REG, -1))
    const x = await row(X)
    expect(reg).toMatchObject({ registrations: 2, metrics_version: METRICS_VERSION })
    // 空间：R1、R2 的个人空间与 RT；TT、MO（最早的所有者是测试账号）、测试与管理员的个人空间不计
    // 库里没有更早的用户时前一天没有行（缺行只补第一个用户注册之后的天），存量从 0 起
    expect(Number(reg?.total_users) - Number(prev?.total_users ?? 0)).toBe(2)
    expect(Number(reg?.total_workspaces) - Number(prev?.total_workspaces ?? 0)).toBe(3)
    expect(x).toMatchObject({
      revenue_subscription: { USD: 3000 },
      revenue_one_time: { USD: 500 },
      paying_users: 1,
      credits_consumed: 7,
      credits_granted: String(50 + 20 + 3),
      daily_grant_count: 1,
      daily_grant_credits: '3',
      media_succeeded: 1,
    })
    expect(reg?.population_digest).toBeTruthy()
    // 对账数据不受影响
    expect(await ledgerAndOrders()).toBe(before)
  })

  it('按注册站点用共用判定分开计数，各站之和等于计入的注册数', async () => {
    const perSite = await db
      .select({ host: userAttribution.signupHost, n: count() })
      .from(user)
      .innerJoin(userAttribution, eq(userAttribution.userId, user.id))
      .where(
        and(
          countedUser(),
          gte(user.createdAt, new Date(at(REG, 0))),
          lt(user.createdAt, new Date(at(addDays(REG, 1), 0))),
        ),
      )
      .groupBy(userAttribution.signupHost)
    expect(perSite.reduce((total, site) => total + site.n, 0)).toBe(
      (await row(REG))?.registrations,
    )
  })
})

describe('不计入名单变化后的补算', { timeout: 120_000 }, () => {
  it('直接改库取消标记：注册日以前的行不补，注册日起最早优先按上限补，补完数字恢复', async () => {
    await settle(S)
    const untouched = (await row(BEFORE))?.population_digest
    await sql`update "user" set test_account=false where id=${users.t}`
    expect(await backfillDailyMetrics(db, S)).toBe(METRICS_BACKFILL_CAP)
    expect((await row(BEFORE))?.population_digest).toBe(untouched)
    expect(await row(REG)).toMatchObject({ registrations: 3 })
    expect(await row(X)).toMatchObject({
      revenue_subscription: { USD: 5000 },
      revenue_one_time: { USD: 900 },
      credits_consumed: 12,
    })
    // 第二晚（同一汇总日再跑一轮）补完
    await settle(S)
    expect(await backfillDailyMetrics(db, S)).toBe(0)
    await refreshCohortRetention(db, S)
    const [cell] = await sql<{ size: number }[]>`
      select cohort_size as size from metrics_cohort_weekly where cohort_week='2007-02-26' limit 1`
    expect(cell?.size).toBe(3)
    // 恢复标记，留给后面的用例
    await sql`update "user" set test_account=true where id=${users.t}`
    await settle(S)
    expect(await row(REG)).toMatchObject({ registrations: 2 })
  })

  it('改角色为管理员同样触发补算', async () => {
    await settle(S)
    await sql`update "user" set role='admin' where id=${users.r2}`
    try {
      await settle(S)
      expect(await row(REG)).toMatchObject({ registrations: 1 })
      expect(await row(X)).toMatchObject({ credits_consumed: 0, media_succeeded: 0 })
    } finally {
      await sql`update "user" set role='user' where id=${users.r2}`
      await settle(S)
    }
    expect(await row(REG)).toMatchObject({ registrations: 2 })
  })

  it('只有新的测试账号注册时，注册日以前的行不过期', async () => {
    await settle(S)
    const late = newId()
    const day = '2007-05-10'
    await sql`insert into "user" (id,name,email,test_account,created_at) values (${late},'Pop',${`${late}@qa.example.com`},true,${at(day)})`
    try {
      // 汇总日以前 day … S 共 11 天的摘要变了，更早的不变
      expect(await backfillDailyMetrics(db, S)).toBe(11)
    } finally {
      await sql`delete from "user" where id=${late}`
      await settle(S)
    }
  })

  it('中途失败的一轮不写入，下一轮仍补', async () => {
    await settle(S)
    await sql`update "user" set test_account=false where id=${users.t}`
    try {
      const failing = Object.assign(Object.create(db), {
        $client: new Proxy(sql, {
          get(target, key, receiver) {
            if (key !== 'begin') return Reflect.get(target, key, receiver)
            return (mode: string, run: (tx: typeof sql) => Promise<unknown>) =>
              target.begin(mode, async (tx) => {
                await run(tx as unknown as typeof sql)
                throw new Error('boom')
              })
          },
        }),
      }) as typeof db
      await expect(backfillDailyMetrics(failing, S)).rejects.toThrow('boom')
      expect(await row(REG)).toMatchObject({ registrations: 2 })
      expect(await backfillDailyMetrics(db, S)).toBe(METRICS_BACKFILL_CAP)
      expect(await row(REG)).toMatchObject({ registrations: 3 })
    } finally {
      await sql`update "user" set test_account=true where id=${users.t}`
      await settle(S)
    }
  })
})

function addDays(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}
