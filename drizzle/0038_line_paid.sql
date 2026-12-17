-- Client request (Dec 16 2026): a payment is marked paid driver by driver, with how each was paid; the payment is
-- paid (closed) once every driver is. A line with nothing to transfer (net $0) is paid when the payment is approved.
ALTER TABLE "core"."payroll_lines" ADD COLUMN "paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."payroll_lines" ADD COLUMN "paid_method" text;--> statement-breakpoint
ALTER TABLE "core"."payroll_lines" ADD COLUMN "paid_reference" text;--> statement-breakpoint
ALTER TABLE "core"."payroll_lines" ADD COLUMN "paid_by_user_id" uuid REFERENCES "core"."users"("user_id");--> statement-breakpoint
ALTER TABLE "core"."payroll_lines" ADD CONSTRAINT "payroll_lines_paid_method" CHECK ("paid_method" IS NULL OR "paid_method" IN ('zelle','transfer','cash','check','other','nothing'));--> statement-breakpoint
-- Payments already marked paid: every line was paid then.
UPDATE "core"."payroll_lines" l SET "paid_at" = r."paid_at" FROM "core"."payroll_runs" r WHERE r."payroll_run_id" = l."payroll_run_id" AND r."run_status" = 'paid' AND l."paid_at" IS NULL;
