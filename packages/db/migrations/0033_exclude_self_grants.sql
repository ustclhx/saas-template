-- rollback-safe: 只新增部分索引并重算派生指标 metrics_daily，旧代码照常读写
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '15min';--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- reason: drizzle 迁移在事务内执行无法 CONCURRENTLY；部分索引只存积分调整审计，建索引扫一遍 audit_log 全表，持 ShareLock 直到迁移事务提交，期间审计写入短暂等待
CREATE INDEX "audit_log_credit_adjust_target_idx" ON "audit_log" USING btree ("target_id") WHERE "audit_log"."action" = 'credits.adjust';--> statement-breakpoint
-- 「积分发出」新口径：不计管理员在后台给自己个人空间的发放（操作人取自 credits.adjust 审计）。
-- 只重算含这类发放的日期（从 credit_grant 的 (source, source_ref) 唯一索引找起，通常只有几天），
-- 每天按 credit_ledger 的 (type, created_at) 索引整天重算为绝对值，重复执行结果相同；积分流水不动。
-- 与 apps/jobs/src/cron/metrics-daily.ts 的 flowsByDay 同一口径。
WITH "self_days" AS (
  SELECT DISTINCT (g."created_at" AT TIME ZONE 'UTC')::date AS "day"
  FROM "credit_grant" g
  JOIN "organization" o ON o."id" = g."workspace_id" AND o."is_personal"
  JOIN "audit_log" a ON a."action" = 'credits.adjust' AND a."target_id" = g."source_ref"
  JOIN "member" m ON m."organization_id" = o."id" AND m."user_id" = a."actor_user_id"
  WHERE g."source" = 'admin'
)
UPDATE "metrics_daily" d SET "credits_granted" = coalesce((
  SELECT sum(l."delta") FROM "credit_ledger" l
  WHERE l."type" IN ('grant', 'adjust') AND l."delta" > 0
    AND l."created_at" >= (d."day"::timestamp AT TIME ZONE 'UTC')
    AND l."created_at" < ((d."day" + 1)::timestamp AT TIME ZONE 'UTC')
    AND NOT (l."ref_type" = 'admin' AND EXISTS (
      SELECT 1 FROM "audit_log" a
      JOIN "organization" o ON o."id" = l."workspace_id" AND o."is_personal"
      JOIN "member" m ON m."organization_id" = o."id" AND m."user_id" = a."actor_user_id"
      WHERE a."action" = 'credits.adjust' AND a."target_id" = l."ref_id"))
), 0)
FROM "self_days" s WHERE d."day" = s."day";
