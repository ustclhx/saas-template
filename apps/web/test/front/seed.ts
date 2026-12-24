import { grant } from '@saas/credits'
import type { Database } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import type { Sql } from 'postgres'

export const modelKey = 'front-local'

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
