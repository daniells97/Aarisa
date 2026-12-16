-- Client request (Dec 16 2026): the owner can approve and pay only some people's days of the dates. An approved day
-- row with no payee is the whole day (as before); with a payee it is that person's work that day only. A day has
-- either one whole-day row or rows per person, never both (kept by the app).
ALTER TABLE "core"."approved_days" ADD COLUMN "payee_id" uuid REFERENCES "core"."payees"("payee_id");--> statement-breakpoint
DROP INDEX IF EXISTS "core"."approved_day_op_date";--> statement-breakpoint
CREATE UNIQUE INDEX "approved_day_op_date" ON "core"."approved_days" USING btree ("operation_id","work_date") WHERE "payee_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "approved_day_op_date_payee" ON "core"."approved_days" USING btree ("operation_id","work_date","payee_id") WHERE "payee_id" IS NOT NULL;
