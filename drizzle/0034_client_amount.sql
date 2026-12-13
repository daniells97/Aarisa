-- What the client pays, read from its own report (T-Force's Payment column, Dec 13 2026).
-- The enum is rebuilt instead of ALTER TYPE … ADD VALUE: migrations run in one transaction, and a value added
-- that way can't be used until it commits (the T-Force layout below uses it).
ALTER TYPE "core"."column_meaning" RENAME TO "column_meaning_old";--> statement-breakpoint
CREATE TYPE "core"."column_meaning" AS ENUM('work_date', 'driver_code', 'driver_name', 'route_code', 'quantity', 'bonus', 'other_revenue', 'other_revenue_reason', 'expected_pay', 'client_amount', 'ignore');--> statement-breakpoint
ALTER TABLE "core"."report_layout_columns" DROP CONSTRAINT "report_layout_columns_quantity";--> statement-breakpoint
ALTER TABLE "core"."report_layout_columns" DROP CONSTRAINT "report_layout_columns_revenue";--> statement-breakpoint
ALTER TABLE "core"."report_layout_columns" ALTER COLUMN "column_meaning" TYPE "core"."column_meaning" USING "column_meaning"::text::"core"."column_meaning";--> statement-breakpoint
ALTER TABLE "core"."report_layout_columns" ADD CONSTRAINT "report_layout_columns_quantity" CHECK ("core"."report_layout_columns"."column_meaning" <> 'quantity' or "core"."report_layout_columns"."service_type_id" is not null);--> statement-breakpoint
ALTER TABLE "core"."report_layout_columns" ADD CONSTRAINT "report_layout_columns_revenue" CHECK ("core"."report_layout_columns"."column_meaning" <> 'other_revenue' or "core"."report_layout_columns"."revenue_type_id" is not null);--> statement-breakpoint
DROP TYPE "core"."column_meaning_old";--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD COLUMN "reported_amount_cents" bigint;--> statement-breakpoint
CREATE OR REPLACE VIEW "core"."v_work_records" AS
SELECT w."work_record_id", w."route_execution_id", e."execution_kind", e."work_date", e."operation_id", e."route_id", e."payee_id",
  e."payee_driver_id" AS "driver_id", e."payee_contractor_id" AS "contractor_id", w."service_type_id", w."service_tier_id", t."tier_code", w."quantity",
  w."client_rate_cents", w."payee_rate_cents", w."pay_cents", w."revenue_cents", w."record_source", w."report_import_id",
  w."extra_job_id", w."payroll_run_id", w."settlement_line_id", w."created_at", w."updated_at", w."reported_amount_cents"
FROM "core"."work_records" w JOIN "core"."v_route_executions" e ON e."route_execution_id" = w."route_execution_id"
LEFT JOIN "core"."service_tiers" t ON t."service_tier_id" = w."service_tier_id"
WHERE w."removed_at" IS NULL;--> statement-breakpoint
-- T-Force's report: its Payment column is what T-Force pays per stop. "Payment per Stop" repeats it and stays unread.
INSERT INTO "core"."report_layout_columns" ("report_layout_id", "source_column_name", "aliases", "column_meaning", "is_required", "sort_order")
SELECT l."report_layout_id", 'Payment', ARRAY['pay','amount']::text[], 'client_amount', false, 3
FROM "core"."report_layouts" l JOIN "core"."operations" o ON o."operation_id" = l."operation_id"
WHERE o."operation_code" = 'tforce' AND l."is_active"
  AND NOT EXISTS (SELECT 1 FROM "core"."report_layout_columns" c WHERE c."report_layout_id" = l."report_layout_id" AND lower(c."source_column_name") = 'payment');
