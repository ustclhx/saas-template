-- rollback-safe: 只新增一张表和两个可空列，旧代码不读也不写；加可空列不改写已有行
-- 迁移器把全部待跑迁移放进同一个事务：先建新表，最后才锁 "subscription"
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
CREATE TABLE "billing_daily_run" (
	"day" date PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"status" text NOT NULL,
	"expected_jobs" jsonb NOT NULL,
	"jobs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"alerted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_daily_run_status_valid" CHECK ("billing_daily_run"."status" in ('running', 'completed', 'incomplete', 'interrupted', 'missed', 'unmonitored'))
);
--> statement-breakpoint
ALTER TABLE "subscription" ADD COLUMN "reconcile_cancel_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscription" ADD COLUMN "remote_missing_at" timestamp with time zone;
