-- rollback-safe: 只新增表、带默认值的列和索引，旧代码不读也不写这些新列和新表，照常运行
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '30s';--> statement-breakpoint
CREATE TABLE "metrics_cohort_weekly" (
	"cohort_week" date NOT NULL,
	"week_offset" smallint NOT NULL,
	"cohort_size" integer NOT NULL,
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
ALTER TABLE "metrics_daily" ADD COLUMN "paying_users" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "credits_granted" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "cohort_activated" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "cohort_paid" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "metrics_version" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- reason: drizzle 迁移在事务内执行无法 CONCURRENTLY；payment 每笔付款一行、表小，构建数秒内完成，期间付款写入短暂等待
CREATE INDEX "payment_paid_at_idx" ON "payment" USING btree ("paid_at");--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- reason: 同上，payment_refund 每笔退款一行、表更小
CREATE INDEX "payment_refund_created_at_idx" ON "payment_refund" USING btree ("created_at");