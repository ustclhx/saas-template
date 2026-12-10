// 统计里算哪些人（exclude-test-accounts-from-metrics）：测试账号与管理员不计入、数据归属的混合情况、
// 不计入名单变化后按摘要补算，以及三条验收。日期选在 2007 年：名单是全库的，这里改标记只让注册日以后的
// 摘要变化，选在其他测试文件的汇总日之后，并行运行时不让它们的行过期。
import { env } from 'cloudflare:workers'
import { isTestAccountEmail } from '@saas/config'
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
// 升级说明里的核验 SQL 与这份逐字相同（scripts/check-upgrade-sql.mjs）
import populationCheck from '../../../packages/db/sql/metrics-population-check.sql?raw'
import {
  backfillDailyMetrics,
  exactJson,
  METRICS_BACKFILL_CAP,
  refreshCohortRetention,
  runMetricsDailyRound,
} from '../src/cron/metrics-daily.ts'

// 衍生项目移植模板迁移时会改编号并加 tpl_ 前缀，按原名结尾匹配，须恰好一个
const migrations = Object.values(
  import.meta.glob<string>('../../../packages/db/migrations/*_exclude_test_accounts.sql', {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
)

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
  w: newId(), // 管理员，角色里夹着制表符与不换行空格
  g: newId(), // 已注销的真实用户：个人空间没有成员行，以前订阅过
  s: newId(), // 管理员，角色里夹着行分隔符与段分隔符（U+2028、U+2029）
}
const spaces = { tt: newId(), rt: newId(), mo: newId() }
const personal = [users.r1, users.r2, users.t, users.a, users.d, users.w, users.g]
const allSpaces = [...personal, ...Object.values(spaces)]
const planId = newId()
const priceId = newId()
const subs = { tt: newId(), rt: newId(), g: newId() }
const purchases = { byT: newId(), byR1: newId() }

beforeAll(async () => {
  for (const [id, email, role, testAccount] of [
    [users.r1, `${users.r1}@pop-real.io`, 'user', false],
    [users.r2, `${users.r2}@pop-real.io`, 'user', false],
    [users.t, `${users.t}@pop-real.io`, 'user', true],
    [users.a, `${users.a}@pop-real.io`, 'user, admin', false],
    [users.d, `deleted+${users.d}@invalid`, 'user', true],
    [users.w, `${users.w}@pop-real.io`, 'user,\tadmin\u00a0', false],
    [users.g, `deleted+${users.g}@invalid`, 'user', false],
    [
      users.s,
      `${users.s}@pop-real.io`,
      `user,${String.fromCharCode(0x2028)}admin${String.fromCharCode(0x2029)}`,
      false,
    ],
  ] as const)
    await sql`insert into "user" (id,name,email,role,test_account,created_at) values (${id},'Pop',${email},${role},${testAccount},${at(REG)})`
  for (const id of personal) {
    await sql`insert into organization (id,name,slug,is_personal,created_at) values (${id},'Pop',${id},true,${at(REG)})`
    // 已注销账号的个人空间没有成员行，按空间 ID 认出所有者
    if (id !== users.d && id !== users.g)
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
    [subs.g, users.g],
  ] as const)
    await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,current_period_start,current_period_end,last_event_at,created_at)
      values (${id},${space},${planId},${priceId},'stripe',${id},'canceled',${at(REG)},${at('2007-04-01')},${at(REG)},${at(REG)})`
  for (const [id, space, buyer] of [
    [purchases.byT, spaces.rt, users.t],
    [purchases.byR1, spaces.rt, users.r1],
  ] as const)
    await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency)
      values (${id},${space},${buyer},${planId},${priceId},'stripe',${id},'paid',1000,'usd')`
  // 订阅按代表所有者：TT（测试账号）不计 2000，RT 计 3000、已注销的 G 计 600；一次性按下单人：T 不计 400，R1 计 500
  for (const [space, kind, purchase, subscription, amount] of [
    [spaces.tt, 'initial', null, subs.tt, 2000],
    [spaces.rt, 'initial', null, subs.rt, 3000],
    [users.g, 'initial', null, subs.g, 600],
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
    [users.g, 'pop-b.example-site.io'],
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
    await sql<
      { n: number }[]
    >`select (select count(*) from credit_ledger where workspace_id in ${sql(allSpaces)})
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
    expect(inMemory.sort()).toEqual([users.r1, users.r2, users.g].sort())
    expect(drizzle.sort()).toEqual(inMemory)
    expect(fromSql.sort()).toEqual(inMemory)
  })

  it('升级说明核验 SQL 认定的不计入账号与程序一致（含各种空白字符的角色）', async () => {
    const cte = /with x as \(([\s\S]*?)\n\s*\), bounds as/.exec(populationCheck)?.[1]
    expect(cte).toBeTruthy()
    const ids = Object.values(users)
    const fromDoc = new Set(
      (await sql.unsafe<{ id: string }[]>(cte ?? 'select null as id where false')).map(
        (row) => row.id,
      ),
    )
    const excluded = new Set(
      (await sql<{ id: string }[]>`${excludedUsers(sql)}`).map((entry) => entry.id),
    )
    expect(ids.filter((id) => fromDoc.has(id)).sort()).toEqual(
      ids.filter((id) => excluded.has(id)).sort(),
    )
    expect(fromDoc.has(users.s)).toBe(true)
  })

  it('迁移补标与注册时的自动标记对同一组邮箱结果一致（域名首尾空白、大小写、一个尾点）', async () => {
    expect(migrations).toHaveLength(1)
    const where = /UPDATE "user" SET "test_account" = true\s+WHERE([\s\S]*?);/.exec(
      migrations[0] ?? '',
    )?.[1]
    expect(where).toBeTruthy()
    const emails = [
      'qa@LAB.Example.Org.',
      'qa@example.com ',
      'qa@\tfoo.test\u00a0',
      'QA@Example.COM',
      'a@mail.example.net',
      'a@x.example',
      'a@notexample.com',
      'a@example.com.cn',
      'a@example.com..',
      'test.lover@gmail.com',
      'deleted+0190@invalid',
      'no-at-sign',
    ]
    const rows = await sql<{ email: string; hit: boolean }[]>`
      select email, coalesce(${sql.unsafe(where ?? 'false')}, false) as hit
      from jsonb_array_elements_text(${JSON.stringify(emails)}::jsonb) as e(email)`
    const fromSql = Object.fromEntries(rows.map((row) => [row.email, row.hit]))
    const runtime = Object.fromEntries(
      emails.map((email) => [email, isTestAccountEmail(email, [])]),
    )
    expect(fromSql).toEqual(runtime)
    expect(runtime['qa@LAB.Example.Org.']).toBe(true)
  })
})

describe('归属与剔除', { timeout: 120_000 }, () => {
  it('混合团队、多个所有者、管理员发放与已注销账号按归属规则计入', async () => {
    const before = await ledgerAndOrders()
    await settle(S)
    const reg = await row(REG)
    const prev = await row(addDays(REG, -1))
    const x = await row(X)
    expect(reg).toMatchObject({ registrations: 3, metrics_version: METRICS_VERSION })
    // 空间：R1、R2、G 的个人空间与 RT；TT、MO（最早的所有者是测试账号）、测试与管理员的个人空间不计
    // 库里没有更早的用户时前一天没有行（缺行只补第一个用户注册之后的天），存量从 0 起
    expect(Number(reg?.total_users) - Number(prev?.total_users ?? 0)).toBe(3)
    expect(Number(reg?.total_workspaces) - Number(prev?.total_workspaces ?? 0)).toBe(4)
    expect(x).toMatchObject({
      revenue_subscription: { USD: 3600 },
      revenue_one_time: { USD: 500 },
      // R1 与已注销的 G：没有成员行也认得出付款人
      paying_users: 2,
      credits_consumed: '7',
      credits_granted: String(50 + 20 + 3),
      daily_grant_count: 1,
      daily_grant_credits: '3',
      media_succeeded: 1,
    })
    expect(reg?.population_digest).toBeTruthy()
    // 漏斗的付款人用同一份代表所有者判定，注册人数与行上的相同时才写核实标记
    expect(reg).toMatchObject({ cohort_paid: 2, cohort_activated: 1 })
    expect(String(reg?.funnel_digest)).toMatch(
      new RegExp(`^${reg?.population_digest}:[0-9a-f]{32}$`),
    )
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
    expect(perSite.reduce((total, site) => total + site.n, 0)).toBe((await row(REG))?.registrations)
  })
})

describe('不计入名单变化后的补算', { timeout: 120_000 }, () => {
  it('直接改库取消标记：注册日以前的行不补，注册日起最早优先按上限补，补完数字恢复', async () => {
    await settle(S)
    const untouched = (await row(BEFORE))?.population_digest
    await sql`update "user" set test_account=false where id=${users.t}`
    expect(await backfillDailyMetrics(db, S)).toBe(METRICS_BACKFILL_CAP)
    expect((await row(BEFORE))?.population_digest).toBe(untouched)
    expect(await row(REG)).toMatchObject({ registrations: 4 })
    expect(await row(X)).toMatchObject({
      revenue_subscription: { USD: 5600 },
      revenue_one_time: { USD: 900 },
      credits_consumed: '12',
    })
    // 单独跑补算只补最早的 55 天；完整一轮连同近 35 天一起补完
    await settle(S)
    expect(await backfillDailyMetrics(db, S)).toBe(0)
    await refreshCohortRetention(db, S)
    const [cell] = await sql<{ size: number }[]>`
      select cohort_size as size from metrics_cohort_weekly where cohort_week='2007-02-26' limit 1`
    expect(cell?.size).toBe(4)
    // 恢复标记，留给后面的用例
    await sql`update "user" set test_account=true where id=${users.t}`
    await settle(S)
    expect(await row(REG)).toMatchObject({ registrations: 3 })
  })

  it('改角色为管理员同样触发补算', async () => {
    await settle(S)
    await sql`update "user" set role='admin' where id=${users.r2}`
    try {
      await settle(S)
      expect(await row(REG)).toMatchObject({ registrations: 2 })
      expect(await row(X)).toMatchObject({ credits_consumed: '0', media_succeeded: 0 })
    } finally {
      await sql`update "user" set role='user' where id=${users.r2}`
      await settle(S)
    }
    expect(await row(REG)).toMatchObject({ registrations: 3 })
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
      expect(await row(REG)).toMatchObject({ registrations: 3 })
      expect(await backfillDailyMetrics(db, S)).toBe(METRICS_BACKFILL_CAP)
      expect(await row(REG)).toMatchObject({ registrations: 4 })
    } finally {
      await sql`update "user" set test_account=true where id=${users.t}`
      await settle(S)
    }
  })
})

describe('重算不破坏历史', { timeout: 120_000 }, () => {
  it('名单连续几晚都在变、汇总日逐日向前时，每轮都全部补完', async () => {
    await settle(S)
    try {
      for (let night = 1; night <= 3; night++) {
        const day = addDays(S, night)
        await sql`update "user" set test_account = not test_account where id=${users.t}`
        await runMetricsDailyRound(db, day)
        const [left] = await sql<{ n: number }[]>`
          select count(*)::int as n from metrics_daily where day > ${addDays(day, -90)}::date and day <= ${day}::date
            and day >= ${REG} and population_digest is distinct from
              (select population_digest from metrics_daily where day=${day})`
        expect(left?.n).toBe(0)
      }
    } finally {
      await sql`update "user" set test_account=true where id=${users.t}`
      await settle(addDays(S, 3))
    }
  })

  it('付费转化的分母留在快照那一刻：标记后总空间数变了，快照空间数与付费空间数不变', async () => {
    const next = addDays(S, 4)
    await runMetricsDailyRound(db, next)
    const before = await row(next)
    // 旧版本任务写的行没有快照空间数，重算前先把当时的空间数留下来
    await sql`update metrics_daily set snapshot_workspaces=null, metrics_version=3 where day=${S}`
    const old = await row(S)
    await sql`update "user" set test_account=true where id=${users.r1}`
    try {
      await runMetricsDailyRound(db, addDays(next, 1))
      const after = await row(next)
      expect(Number(after?.total_workspaces)).toBeLessThan(Number(before?.total_workspaces))
      expect(after).toMatchObject({
        snapshot_workspaces: before?.total_workspaces,
        paid_workspaces: before?.paid_workspaces,
      })
      expect((await row(S))?.snapshot_workspaces).toBe(old?.total_workspaces)
    } finally {
      await sql`update "user" set test_account=false where id=${users.r1}`
      await settle(addDays(next, 1))
    }
  })

  it('某天合计超过 32 位整数时照常写入，不拖累其他日子', async () => {
    const day = '2007-05-01'
    const ids = [newId(), newId(), newId(), newId()]
    const big = 2_000_000_000
    for (const id of ids.slice(0, 2))
      await sql`insert into credit_ledger (id,workspace_id,user_id,type,delta,created_at) values (${id},${users.r1},${users.r1},'consume',${-big},${at(day)})`
    for (const id of ids.slice(2))
      await sql`insert into credit_hold (id,workspace_id,user_id,amount,status,ref_type,ref_id,overage_absorbed,updated_at) values (${id},${users.r1},${users.r1},1,'captured','ai_message',${newId()},${big},${at(day)})`
    // 这天没过期时超额保留原值（见下一个用例），标成旧版本行让它整行重算
    await sql`update metrics_daily set metrics_version=3 where day=${day}`
    try {
      await runMetricsDailyRound(db, S)
      expect(await row(day)).toMatchObject({
        credits_consumed: '4000000000',
        overage_absorbed: '4000000000',
        overage_by_model: { unknown: 4_000_000_000 },
      })
      expect(await row(X)).toMatchObject({ credits_consumed: '7' })
    } finally {
      const admin = createDb(env.HYPERDRIVE_MIGRATOR).$client
      await admin`delete from credit_ledger where id in ${admin(ids)}`
      await admin`delete from credit_hold where id in ${admin(ids)}`
      await sql`update metrics_daily set metrics_version=3 where day=${day}`
      await settle(S)
    }
  })

  it('超过 2^53 的积分合计写库时不经双精度：bigint 列与按模型的 jsonb 都精确', async () => {
    const exact = 9_007_199_254_740_993n
    const text = exactJson([{ total: exact, byModel: { m: exact } }])
    expect(text).toBe('[{"total":9007199254740993,"byModel":{"m":9007199254740993}}]')
    const [stored] = await sql<{ total: string; model: string }[]>`
      select v.total::text as total, (v."byModel"->>'m') as model
      from jsonb_to_recordset(${text}::text::jsonb) as v(total bigint, "byModel" jsonb)`
    expect(stored).toEqual({ total: '9007199254740993', model: '9007199254740993' })
  })

  it('内容清理后，没过期的天保留生成、超额按模型、近 35 天以前的漏斗激活与留存；名单变了必须重算时补不回来', async () => {
    const admin = createDb(env.HYPERDRIVE_MIGRATOR).$client
    const day = '2007-05-02'
    const conversation = newId()
    const message = newId()
    const hold = newId()
    const task = newId()
    await sql`insert into ai_conversation (id,workspace_id,user_id,model_key) values (${conversation},${users.g},${users.g},'m')`
    for (const [id, role] of [
      [message, 'assistant'],
      [newId(), 'user'],
    ] as const)
      await sql`insert into ai_message (id,conversation_id,workspace_id,role,model_key,status,created_at,updated_at)
        values (${id},${conversation},${users.g},${role},'model-x','completed',${at(day)},${at(day)})`
    await sql`insert into credit_hold (id,workspace_id,user_id,amount,status,ref_type,ref_id,overage_absorbed,updated_at)
      values (${hold},${users.g},${users.g},1,'captured','ai_message',${message},6,${at(day)})`
    await sql`insert into ai_task (id,workspace_id,user_id,kind,model_key,pricing,status,input,provider,provider_request_key,deadline_at,created_at,updated_at,finished_at)
      values (${task},${users.g},${users.g},'image','m','{}'::jsonb,'failed','{}'::jsonb,'p',${newId()},${at('2007-06-30')},${at(day)},${at(day)},${at(day)})`
    await sql`update metrics_daily set metrics_version=3 where day=${day}`
    const purge = async () => {
      await admin`delete from ai_message where conversation_id=${conversation}`
      await admin`delete from ai_conversation where id=${conversation}`
      await admin`delete from ai_task where id=${task}`
    }
    const retained = async () =>
      (
        await sql<{ n: number }[]>`select coalesce(sum(retained),0)::int as n
          from metrics_cohort_weekly where cohort_week='2007-04-30'`
      )[0]?.n
    // 留存要有活动周在第 1–4 周的注册周：另建一个 05-01 注册、05-08 发过消息的真实用户
    const fresh = newId()
    const chat = newId()
    await sql`insert into "user" (id,name,email,created_at) values (${fresh},'Pop',${`${fresh}@pop-real.io`},${at('2007-05-01')})`
    await sql`insert into ai_conversation (id,workspace_id,user_id,model_key) values (${chat},${users.g},${fresh},'m')`
    await sql`insert into ai_message (id,conversation_id,workspace_id,role,model_key,status,created_at,updated_at)
      values (${newId()},${chat},${users.g},'user','m','completed',${at('2007-05-08')},${at('2007-05-08')})`
    try {
      await settle(S)
      const kept = {
        text_completed: 1,
        media_failed: 1,
        overage_absorbed: '6',
        overage_by_model: { 'model-x': 6 },
      }
      expect(await row(day)).toMatchObject(kept)
      // REG 在近 35 天以外、上次核实后名单没变：激活保留上次的值，g 后来在 05-02 的回复不再计入
      expect(await row(REG)).toMatchObject({ cohort_activated: 1 })
      expect(await retained()).toBe(1)
      await purge()
      await admin`delete from ai_message where conversation_id=${chat}`
      await settle(S)
      expect(await row(day)).toMatchObject(kept)
      expect(await row(REG)).toMatchObject({ cohort_activated: 1 })
      expect(await retained()).toBe(1)

      await sql`update "user" set test_account=true where id=${users.r2}`
      await settle(S)
      expect(await row(day)).toMatchObject({
        text_completed: 0,
        media_failed: 0,
        overage_absorbed: '6',
        overage_by_model: { unknown: 6 },
      })
      expect(await retained()).toBe(0)
    } finally {
      await sql`update "user" set test_account=false where id=${users.r2}`
      await purge()
      await admin`delete from ai_message where conversation_id=${chat}`
      await admin`delete from ai_conversation where id=${chat}`
      await admin`delete from "user" where id=${fresh}`
      await admin`delete from credit_hold where id=${hold}`
      await settle(S)
    }
  })

  it('近 35 天的注册日激活每晚按现有数据覆盖：后来才生成的人计入，内容清理后变少、不取较大值', async () => {
    const admin = createDb(env.HYPERDRIVE_MIGRATOR).$client
    const day = '2007-05-17'
    const fresh = newId()
    const task = newId()
    await sql`insert into "user" (id,name,email,created_at) values (${fresh},'Pop',${`${fresh}@pop-real.io`},${at(day)})`
    const activated = async () => (await row(day))?.cohort_activated
    try {
      await settle(S)
      const before = await activated()
      await sql`insert into ai_task (id,workspace_id,user_id,kind,model_key,pricing,status,input,provider,provider_request_key,deadline_at,created_at,updated_at,finished_at)
        values (${task},${users.g},${fresh},'image','m','{}'::jsonb,'succeeded','{}'::jsonb,'p',${newId()},${at('2007-06-30')},${at('2007-05-18')},${at('2007-05-18')},${at('2007-05-18')})`
      await settle(S)
      expect(await activated()).toBe(Number(before) + 1)
      const reg = await row(day)
      expect(String(reg?.funnel_digest)).toMatch(
        new RegExp(`^${reg?.population_digest}:[0-9a-f]{32}$`),
      )
      await admin`delete from ai_task where id=${task}`
      await settle(S)
      expect(await activated()).toBe(before)
    } finally {
      await admin`delete from ai_task where id=${task}`
      await admin`delete from "user" where id=${fresh}`
      await settle(S)
    }
  })

  it('近 90 天以前的行名单变了不再重算，漏斗不写核实标记，激活保留历史值', async () => {
    // 04-01 起满 90 天以后，REG 那行落在漏斗窗口内、补算窗口外
    const day = '2007-07-20'
    await settle(S)
    const before = (await row(REG))?.cohort_activated
    expect(before).toBe(1)
    // 标记当天唯一激活过的真实用户：补算窗口外的激活不能被覆盖成 0
    await sql`update "user" set test_account=true where id=${users.r2}`
    try {
      await runMetricsDailyRound(db, day)
      const reg = await row(REG)
      expect(reg).toMatchObject({ registrations: 3, funnel_digest: null, cohort_activated: before })
    } finally {
      await sql`update "user" set test_account=false where id=${users.r2}`
    }
  })
})

function addDays(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}
