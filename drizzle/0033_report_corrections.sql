ALTER TABLE "core"."work_records" ADD COLUMN "report_quantity" integer;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD COLUMN "corrected_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD COLUMN "corrected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD COLUMN "correction_note" text;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD COLUMN "removed_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD COLUMN "removal_note" text;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD CONSTRAINT "work_records_corrected_by_user_id_users_user_id_fk" FOREIGN KEY ("corrected_by_user_id") REFERENCES "core"."users"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD CONSTRAINT "work_records_removed_by_user_id_users_user_id_fk" FOREIGN KEY ("removed_by_user_id") REFERENCES "core"."users"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD CONSTRAINT "work_records_correction" CHECK (("core"."work_records"."report_quantity" is null) = ("core"."work_records"."corrected_at" is null) and ("core"."work_records"."corrected_at" is null or ("core"."work_records"."corrected_by_user_id" is not null and "core"."work_records"."correction_note" is not null)));--> statement-breakpoint
ALTER TABLE "core"."work_records" ADD CONSTRAINT "work_records_removal" CHECK ("core"."work_records"."removed_at" is null or ("core"."work_records"."removed_by_user_id" is not null and "core"."work_records"."removal_note" is not null));--> statement-breakpoint
-- A removed report row stays in work_records but leaves the view, so nothing reads it as work, pay or revenue.
CREATE OR REPLACE VIEW "core"."v_work_records" AS
SELECT w."work_record_id", w."route_execution_id", e."execution_kind", e."work_date", e."operation_id", e."route_id", e."payee_id",
  e."payee_driver_id" AS "driver_id", e."payee_contractor_id" AS "contractor_id", w."service_type_id", w."service_tier_id", t."tier_code", w."quantity",
  w."client_rate_cents", w."payee_rate_cents", w."pay_cents", w."revenue_cents", w."record_source", w."report_import_id",
  w."extra_job_id", w."payroll_run_id", w."settlement_line_id", w."created_at", w."updated_at"
FROM "core"."work_records" w JOIN "core"."v_route_executions" e ON e."route_execution_id" = w."route_execution_id"
LEFT JOIN "core"."service_tiers" t ON t."service_tier_id" = w."service_tier_id"
WHERE w."removed_at" IS NULL;
