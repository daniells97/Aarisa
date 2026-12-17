DROP INDEX "core"."period_op_start";--> statement-breakpoint
ALTER TABLE "core"."pay_periods" ADD COLUMN "period_kind" text DEFAULT 'regular' NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."pay_periods" ADD COLUMN "payee_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."pay_periods" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "core"."pay_periods" ADD COLUMN "created_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."pay_periods" ADD CONSTRAINT "pay_periods_payee_id_payees_payee_id_fk" FOREIGN KEY ("payee_id") REFERENCES "core"."payees"("payee_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."pay_periods" ADD CONSTRAINT "pay_periods_created_by_user_id_users_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "core"."users"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "period_op_start" ON "core"."pay_periods" USING btree ("operation_id","start_date") WHERE period_kind = 'regular';