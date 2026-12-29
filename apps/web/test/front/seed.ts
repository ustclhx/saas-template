import { grant } from '@saas/credits'
import type { Database } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import type { Sql } from 'postgres'
import type { PricingKind } from '../../src/features/marketing/pricing-data.ts'

export const modelKey = 'front-local'

/**
 * 只建本项目卖的套餐（pricing-kind.project.ts）：订阅一个月付加年付、一个只有年付，积分包一个。
 * 返回套餐个数，和结构化数据里应有的全部金额。
 */
export async function seedPricing(sql: Sql, provider: string, kind: PricingKind) {
  const features = sql.json({ ...DEFAULT_FREE_FEATURES })
  const amounts: string[] = []
  let plans = 0
  if (kind !== 'packs') {
    const [planId, yearlyId] = [newId(), newId()]
    await sql`insert into plan (id,key,name,type,credits,features,sort)
      values (${planId},'front-sub','Front Sub','subscription',500,${features},1),
        (${yearlyId},'front-yearly','Front Yearly','subscription',700,${features},3)`
    await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency)
      values (${newId()},${planId},${provider},'front-month','month',2345,'usd'),
        (${newId()},${planId},${provider},'front-year','year',123450,'usd'),
        (${newId()},${yearlyId},${provider},'front-yearly','year',98760,'usd')`
    amounts.push('23.45', '1234.50', '987.60')
    plans += 2
  }
  if (kind !== 'subscriptions') {
    const packId = newId()
    await sql`insert into plan (id,key,name,type,credits,features,sort)
      values (${packId},'front-pack','Front Pack','credit_pack',300,'{}',2)`
    await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency)
      values (${newId()},${packId},${provider},'front-pack',null,678,'usd')`
    amounts.push('6.78')
    plans += 1
  }
  return { plans, amounts: amounts.sort() }
}

/** 建一个指向本机假模型的文本模型，并让该空间有权使用、有积分；返回模型 id */
export async function seedChat(sql: Sql, db: Database, workspaceId: string) {
  const modelId = newId()
  const [planId, priceId] = [newId(), newId()]
  await sql`insert into ai_model (id,key,kind,provider,provider_model_id,pricing,params_schema,supports_tools,sort)
    values (${modelId},${modelKey},'text','openai','local',
      ${sql.json({ mode: 'per_call', credits: 2, limits: { maxInputTokens: 20_000, maxOutputTokens: 1_000 } })},'{}',true,-1000)`
  await sql`insert into plan (id,key,name,type,credits,features,sort,active)
    values (${planId},${modelKey},'Front','subscription',0,
      ${sql.json({ ...DEFAULT_FREE_FEATURES, models: [modelKey] })},1000,false)`
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency,active)
    values (${priceId},${planId},'stripe',${priceId},'month',0,'usd',false)`
  await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,
    provider_subscription_id,status,current_period_start,current_period_end,cancel_at_period_end,canceled_at,last_event_at)
    values (${newId()},${workspaceId},${planId},${priceId},'stripe',${newId()},
      'canceled',now(),now()+interval '1 day',true,now(),now())`
  await grant(db, {
    workspaceId,
    source: 'admin',
    sourceRef: modelKey,
    amount: 100,
  })
  return modelId
}
