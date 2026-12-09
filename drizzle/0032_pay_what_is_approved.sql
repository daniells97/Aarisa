ALTER TABLE "core"."pay_periods" ALTER COLUMN "period_kind" SET DEFAULT 'payment';--> statement-breakpoint
ALTER TABLE "core"."approved_days" ADD COLUMN "payroll_run_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."pay_adjustments" ADD COLUMN "is_late" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."pay_periods" ADD COLUMN "includes_earlier" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."approved_days" ADD CONSTRAINT "approved_days_payroll_run_id_payroll_runs_payroll_run_id_fk" FOREIGN KEY ("payroll_run_id") REFERENCES "core"."payroll_runs"("payroll_run_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approved_days_run" ON "core"."approved_days" USING btree ("payroll_run_id");--> statement-breakpoint
-- Pay what is approved (Dec 9 2026). Days of runs approved before this model count as approved and paid,
-- so no payment pays them again.
INSERT INTO "core"."approved_days" ("operation_id", "work_date", "approved_by_user_id", "approved_at", "payroll_run_id")
SELECT p."operation_id", d::date, r."approved_by_user_id", r."approved_at", r."payroll_run_id"
FROM "core"."pay_periods" p
JOIN "core"."payroll_runs" r ON r."pay_period_id" = p."pay_period_id"
CROSS JOIN LATERAL generate_series(p."start_date", p."end_date", interval '1 day') d
WHERE r."run_status" IN ('approved', 'paid') AND p."payee_id" IS NULL AND r."approved_by_user_id" IS NOT NULL AND r."approved_at" IS NOT NULL
ON CONFLICT ("operation_id", "work_date") DO UPDATE SET "payroll_run_id" = EXCLUDED."payroll_run_id";--> statement-breakpoint
-- Corrections for days already paid (accepted claims) are late corrections; those whose payroll wasn't
-- approved yet wait for the next payment.
UPDATE "core"."pay_adjustments" SET "is_late" = true
WHERE "pay_period_id" IS NOT NULL AND "route_execution_id" IS NOT NULL AND "driver_loan_id" IS NULL;--> statement-breakpoint
UPDATE "core"."pay_adjustments" a SET "pay_period_id" = NULL
WHERE a."is_late" AND NOT EXISTS (
  SELECT 1 FROM "core"."payroll_runs" r WHERE r."pay_period_id" = a."pay_period_id" AND r."run_status" IN ('approved', 'paid'));--> statement-breakpoint
-- Loan repayments put on a payroll that was never approved weren't taken: they are removed (the owner takes
-- them back in a payment), and the removal is written to the change log.
WITH gone AS (
  DELETE FROM "core"."pay_adjustments" a
  WHERE a."driver_loan_id" IS NOT NULL AND a."pay_period_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "core"."payroll_runs" r WHERE r."pay_period_id" = a."pay_period_id" AND r."run_status" IN ('approved', 'paid'))
  RETURNING a.*
)
INSERT INTO "core"."audit_log" ("table_name", "record_id", "audit_action", "before_data", "after_data", "audit_source")
SELECT 'pay_adjustments', g."pay_adjustment_id", 'delete', to_jsonb(g), NULL, 'system' FROM gone g;
