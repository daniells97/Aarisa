-- AAR-004 (Dec 16 2026): Aarisa's weeks run Sunday to Saturday, as it pays its drivers; they ran Monday to Sunday.
-- What was keyed by a Monday moves to its Sunday. Both clients' reports run Monday to Saturday, so no work changes week.
-- Each exception goes to the week of its own date.
UPDATE "core"."exceptions" SET "period_start_date" = "work_date" - extract(dow from "work_date")::int
  WHERE "period_start_date" <> "work_date" - extract(dow from "work_date")::int;--> statement-breakpoint
-- Weekly expected lines (Monday to Sunday) become Sunday to Saturday; a line already paid keeps its due date.
UPDATE "core"."settlement_lines" SET "period_start_date" = "period_start_date" - 1, "period_end_date" = "period_end_date" - 1,
  "expected_date" = CASE WHEN "settlement_status" = 'paid' THEN "expected_date" ELSE "expected_date" - 1 END
  WHERE extract(dow from "period_start_date") = 1 AND "period_end_date" = "period_start_date" + 6;--> statement-breakpoint
-- Each client's pay cycle starts on a Sunday (T-Force weekly, Hovership every two weeks).
UPDATE "core"."operations" SET "cycle_anchor_date" = "cycle_anchor_date" - extract(dow from "cycle_anchor_date")::int
  WHERE extract(dow from "cycle_anchor_date") <> 0;
