-- rollback-safe: 只给 "credit_hold" 与 "credit_ledger" 各加一个可空列，旧代码不读也不写；加可空列不改写已有行
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
ALTER TABLE "credit_hold" ADD COLUMN "purpose" text;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "purpose" text;