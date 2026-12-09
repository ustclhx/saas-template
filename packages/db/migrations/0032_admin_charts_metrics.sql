-- rollback-safe: 只新增表、带默认值的列和索引，旧代码不读也不写这些新列和新表，照常运行
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '30s';--> statement-breakpoint
CREATE TABLE "metrics_cohort_weekly" (
	"cohort_week" date NOT NULL,
	-- squawk-ignore prefer-bigint-over-smallint -- reason: 距注册周的周数，最多约 12 周，远低于 smallint 上限
	"week_offset" smallint NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 单周注册人数，与 metrics_daily 的人数列一致用 integer
	"cohort_size" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 单周留存人数不超过该周注册人数
	"retained" integer NOT NULL,
	"data_through" timestamp with time zone NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metrics_cohort_weekly_cohort_week_week_offset_pk" PRIMARY KEY("cohort_week","week_offset")
);
--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "revenue_one_time" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "revenue_subscription" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "refunds_one_time" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "refunds_subscription" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
-- squawk-ignore prefer-bigint-over-int -- reason: 单日付款人数，与 metrics_daily 已有人数列一致
ALTER TABLE "metrics_daily" ADD COLUMN "paying_users" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "credits_granted" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
-- squawk-ignore prefer-bigint-over-int -- reason: 单日注册人数中的激活人数，不超过当日注册数
ALTER TABLE "metrics_daily" ADD COLUMN "cohort_activated" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- squawk-ignore prefer-bigint-over-int -- reason: 单日注册人数中的付款人数，不超过当日注册数
ALTER TABLE "metrics_daily" ADD COLUMN "cohort_paid" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- squawk-ignore prefer-bigint-over-smallint -- reason: 汇总口径版本号，只会个位数递增
ALTER TABLE "metrics_daily" ADD COLUMN "metrics_version" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "funnel_through" timestamp with time zone;--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- reason: drizzle 迁移在事务内执行无法 CONCURRENTLY；payment 每笔付款一行、表小，构建数秒内完成，期间付款写入短暂等待
CREATE INDEX "payment_paid_at_idx" ON "payment" USING btree ("paid_at");--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- reason: 同上，payment_refund 每笔退款一行、表更小
CREATE INDEX "payment_refund_created_at_idx" ON "payment_refund" USING btree ("created_at");--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- reason: drizzle 迁移在事务内执行无法 CONCURRENTLY；建索引仍要扫一遍 payment 全表（部分索引只存有退款的行），持 ShareLock 直到迁移事务提交，期间付款写入等待；36.5 万行样本构建约 64 毫秒
CREATE INDEX "payment_refunded_updated_at_idx" ON "payment" USING btree ("updated_at") WHERE "payment"."refunded_amount" > 0;--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- reason: drizzle 迁移在事务内执行无法 CONCURRENTLY；建索引扫一遍 credit_ledger 全表，持 ShareLock 直到迁移事务提交，期间积分写入等待；200 万行样本构建约 92 毫秒。lock_timeout 5 秒只限制等锁，statement_timeout 30 秒限制每条语句，超时则整个迁移回滚、可重跑
CREATE INDEX "credit_ledger_type_created_at_idx" ON "credit_ledger" USING btree ("type","created_at");
