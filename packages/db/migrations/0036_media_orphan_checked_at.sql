-- rollback-safe: 只给 "ai_task" 加一个可空列，旧代码不读也不写；加可空列不改写已有行
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
ALTER TABLE "ai_task" ADD COLUMN "orphan_checked_at" timestamp with time zone;
