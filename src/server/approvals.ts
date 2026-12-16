import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { approvedDays, exceptions, executionView, reportImports, users } from '~/db/schema';
import { addDays, weekStart } from '~/domain/dates';
import { can } from '~/domain/permissions';
import { assertCan, type Actor } from './actor';
import { audit } from './audit';
import { RuleError } from './errors';
import { getOperation } from './ops';
import { payeeNameMaps } from './people';

// Approving records by day (client request, Dec 9 2026): the owner reviews any dates (one day, Dec 1–10, a week)
// and approves them; approved days are locked and only they are paid. A payment pays approved days (payroll.ts).

const MAX_DAYS = 93;

function datesOf(from: string, to: string) {
  if (to < from || addDays(from, MAX_DAYS - 1) < to) throw new RuleError('invalid_range');
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Whether `date` is approved for the operation (its records can't change). */
export async function isDayApproved(tx: Tx, operationId: string, date: string) {
  const [row] = await tx.select({ id: approvedDays.id }).from(approvedDays).where(and(eq(approvedDays.operationId, operationId), eq(approvedDays.date, date))).limit(1);
  return !!row;
}

/** Approved dates of an operation within dates. */
export async function approvedDates(tx: Tx, operationId: string, from: string, to: string) {
  const rows = await tx.select({ date: approvedDays.date }).from(approvedDays)
    .where(and(eq(approvedDays.operationId, operationId), gte(approvedDays.date, from), lte(approvedDays.date, to)));
  return new Set(rows.map((r) => r.date));
}

/** What approving the dates needs: no open differences and the client's report for every day with work. */
async function blockersFor(tx: Tx, op: Awaited<ReturnType<typeof getOperation>>, dates: string[]) {
  const from = dates[0]!, to = dates.at(-1)!;
  const [open] = await tx.select({ n: sql<number>`count(*)::int` }).from(exceptions)
    .where(and(eq(exceptions.operationId, op.id), eq(exceptions.status, 'open'), gte(exceptions.date, from), lte(exceptions.date, to)));
  const imports = await tx.select({ start: reportImports.periodStart, end: reportImports.periodEnd }).from(reportImports)
    .where(and(eq(reportImports.operationId, op.id), lte(reportImports.periodStart, to), gte(reportImports.periodEnd, addDays(from, -6)), inArray(reportImports.status, ['done', 'partial'])));
  // Reports are weekly: one covers the whole weeks of its dates (a Sunday without deliveries isn't in the file).
  // Only a day with work needs it (someone on the day's list, or work recorded): a day nobody worked has nothing to
  // check, so approving Nov 1 to 30 isn't held by empty weeks (client request, Dec 16 2026).
  const worked = new Set((await tx.selectDistinct({ date: executionView.date }).from(executionView)
    .where(and(eq(executionView.operationId, op.id), gte(executionView.date, from), lte(executionView.date, to), ne(executionView.status, 'off')))).map((r) => r.date));
  const missingReport = dates.filter((d) => worked.has(d) && !imports.some((i) => i.start && i.end && weekStart(i.start) <= d && addDays(weekStart(i.end), 6) >= d));
  return { openExceptions: op.blocksPayrollOnExceptions ? open?.n ?? 0 : 0, missingReport };
}

/** Days already paid (in an approved or paid payment) can't lose their approval. */
async function paidDates(tx: Tx, op: Awaited<ReturnType<typeof getOperation>>, dates: string[]) {
  const rows = await tx.select({ date: approvedDays.date }).from(approvedDays)
    .where(and(eq(approvedDays.operationId, op.id), inArray(approvedDays.date, dates), isNotNull(approvedDays.payrollRunId)));
  return rows.map((r) => r.date).sort();
}

export async function dayApprovalState(tx: Tx, actor: Actor, input: { operation: string; from: string; to: string }) {
  assertCan(actor, 'payroll.view');
  const op = await getOperation(tx, input.operation);
  const dates = datesOf(input.from, input.to);
  const approved = await approvedDates(tx, op.id, input.from, input.to);
  const pending = dates.filter((d) => !approved.has(d));
  const blockers = pending.length ? await blockersFor(tx, op, pending) : { openExceptions: 0, missingReport: [] };
  const paid = approved.size ? await paidDates(tx, op, [...approved].sort()) : [];
  const last = approved.size ? (await tx.select({ at: approvedDays.approvedAt, by: users.name }).from(approvedDays).leftJoin(users, eq(users.id, approvedDays.approvedBy))
    .where(and(eq(approvedDays.operationId, op.id), gte(approvedDays.date, input.from), lte(approvedDays.date, input.to))).orderBy(asc(approvedDays.approvedAt)))[0] : null;
  const owner = can(actor.role, 'payroll.approve');
  // People on a daily list with no driver code: approving is allowed, but they aren't paid those days, so the
  // button asks first (client request, Dec 9 2026).
  const noCode = op.driverSource === 'daily_list' && pending.length ? await withoutCode(tx, op.id, pending) : [];
  return {
    days: dates.length, approved: [...approved].sort(), pending, noCode,
    blockers, canApprove: owner && pending.length > 0 && blockers.openExceptions === 0 && blockers.missingReport.length === 0,
    canUndo: owner && approved.size > 0 && paid.length === 0, paid,
    approvedBy: last?.by ?? null, approvedAt: last?.at?.toISOString() ?? null, owner,
  };
}

/** Approves every day of the range not approved yet; refused while a difference is open or a report is missing. */
export async function approveDays(tx: Tx, actor: Actor, input: { operation: string; from: string; to: string }) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  const dates = datesOf(input.from, input.to);
  const approved = await approvedDates(tx, op.id, input.from, input.to);
  const pending = dates.filter((d) => !approved.has(d));
  if (!pending.length) return { approved: 0 };
  const b = await blockersFor(tx, op, pending);
  if (b.openExceptions) throw new RuleError('open_exceptions');
  if (b.missingReport.length) throw new RuleError('missing_report');
  const rows = await tx.insert(approvedDays).values(pending.map((date) => ({ operationId: op.id, date, approvedBy: actor.userId! }))).returning();
  await audit(tx, rows.map((r) => ({ table: 'approved_days', recordId: r.id, action: 'approve' as const, after: r, userId: actor.userId, source: actor.source })));
  return { approved: rows.length };
}

/** Takes the approval back (owner), only while none of those days is in an approved or paid payroll. */
export async function unapproveDays(tx: Tx, actor: Actor, input: { operation: string; from: string; to: string }) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  const dates = datesOf(input.from, input.to);
  const approved = [...(await approvedDates(tx, op.id, input.from, input.to))].sort();
  if (!approved.length) return { removed: 0 };
  if ((await paidDates(tx, op, approved)).length) throw new RuleError('period_locked');
  const rows = await tx.delete(approvedDays).where(and(eq(approvedDays.operationId, op.id), inArray(approvedDays.date, dates))).returning();
  await audit(tx, rows.map((r) => ({ table: 'approved_days', recordId: r.id, action: 'delete' as const, before: r, after: null, userId: actor.userId, source: actor.source })));
  return { removed: rows.length };
}

/** People on the daily list with no driver code on these days (not marked as not working). */
export async function withoutCode(tx: Tx, operationId: string, dates: string[]) {
  const rows = await tx.select({ id: executionView.id, date: executionView.date, driverId: executionView.payeeDriverId }).from(executionView)
    .where(and(eq(executionView.operationId, operationId), eq(executionView.kind, 'route'), inArray(executionView.date, dates),
      isNull(executionView.routeId), isNotNull(executionView.payeeDriverId), ne(executionView.status, 'off')));
  const { driver } = await payeeNameMaps(tx);
  return rows.map((r) => ({ executionId: r.id, date: r.date, name: driver.get(r.driverId!) ?? '' }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}
