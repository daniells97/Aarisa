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

export type ApprovalRow = { id: string; date: string; payeeId: string | null; runId: string | null };

/** Approval rows of an operation in dates (from null: every day up to `to`), oldest day first. */
export async function approvalRows(tx: Tx, operationId: string, from: string | null, to: string): Promise<ApprovalRow[]> {
  return tx.select({ id: approvedDays.id, date: approvedDays.date, payeeId: approvedDays.payeeId, runId: approvedDays.payrollRunId }).from(approvedDays)
    .where(and(eq(approvedDays.operationId, operationId), from ? gte(approvedDays.date, from) : undefined, lte(approvedDays.date, to)))
    .orderBy(asc(approvedDays.date));
}

/**
 * The approval that covers one person's work on a day: their own row (only some people approved that day,
 * Dec 16 2026) or the whole-day row.
 */
export function approvalLookup(rows: ApprovalRow[]) {
  const whole = new Map<string, ApprovalRow>();
  const person = new Map<string, ApprovalRow>();
  for (const r of rows) (r.payeeId ? person.set(`${r.date}|${r.payeeId}`, r) : whole.set(r.date, r));
  return (date: string, payeeId: string | null | undefined) => (payeeId ? person.get(`${date}|${payeeId}`) : undefined) ?? whole.get(date);
}

/** Who has work on each day (on the list and not off, or with work recorded), by payee. */
export async function workersOn(tx: Tx, operationId: string, dates: string[]) {
  const out = new Map<string, Set<string>>();
  if (!dates.length) return out;
  const rows = await tx.selectDistinct({ date: executionView.date, payeeId: executionView.payeeId }).from(executionView)
    .where(and(eq(executionView.operationId, operationId), inArray(executionView.date, dates), ne(executionView.status, 'off'), isNotNull(executionView.payeeId)));
  for (const r of rows) (out.get(r.date) ?? out.set(r.date, new Set()).get(r.date)!).add(r.payeeId!);
  return out;
}

/** Whether `date` has any approval for the operation (its records can't change). */
export async function isDayApproved(tx: Tx, operationId: string, date: string) {
  const [row] = await tx.select({ id: approvedDays.id }).from(approvedDays).where(and(eq(approvedDays.operationId, operationId), eq(approvedDays.date, date))).limit(1);
  return !!row;
}

/** Dates of an operation within dates with any approval (the whole day or some people). */
export async function approvedDates(tx: Tx, operationId: string, from: string, to: string) {
  return new Set((await approvalRows(tx, operationId, from, to)).map((r) => r.date));
}

/**
 * Each date's approval: approved when the whole day is, or every person with work that day is; else pending, with
 * the people still to approve on a day where only some were (Dec 16 2026).
 */
async function datesState(tx: Tx, operationId: string, dates: string[]) {
  const rows = await approvalRows(tx, operationId, dates[0]!, dates.at(-1)!);
  const whole = new Set(rows.filter((r) => !r.payeeId).map((r) => r.date));
  const byDate = new Map<string, Set<string>>();
  for (const r of rows) if (r.payeeId) (byDate.get(r.date) ?? byDate.set(r.date, new Set()).get(r.date)!).add(r.payeeId);
  const workers = await workersOn(tx, operationId, [...byDate.keys()]);
  const missing = new Map<string, string[]>();
  for (const [d, done] of byDate) {
    const left = [...(workers.get(d) ?? [])].filter((p) => !done.has(p));
    if (left.length) missing.set(d, left);
  }
  const approved = dates.filter((d) => whole.has(d) || (byDate.has(d) && !missing.has(d)));
  const set = new Set(approved);
  return { rows, approved, pending: dates.filter((d) => !set.has(d)), missing };
}

/** What approving the dates needs: no open differences and the client's report for every day with work. */
async function blockersFor(tx: Tx, op: Awaited<ReturnType<typeof getOperation>>, dates: string[]) {
  const from = dates[0]!, to = dates.at(-1)!;
  const openRows = op.blocksPayrollOnExceptions ? await tx.select({ date: exceptions.date }).from(exceptions)
    .where(and(eq(exceptions.operationId, op.id), eq(exceptions.status, 'open'), gte(exceptions.date, from), lte(exceptions.date, to))) : [];
  const inDates = new Set(dates);
  const openDates = [...new Set(openRows.map((r) => r.date).filter((d) => inDates.has(d)))].sort();
  const imports = await tx.select({ start: reportImports.periodStart, end: reportImports.periodEnd }).from(reportImports)
    .where(and(eq(reportImports.operationId, op.id), lte(reportImports.periodStart, to), gte(reportImports.periodEnd, addDays(from, -6)), inArray(reportImports.status, ['done', 'partial'])));
  // Reports are weekly: one covers the whole weeks of its dates (a Sunday without deliveries isn't in the file).
  // Only a day with work needs it (someone on the day's list, or work recorded): a day nobody worked has nothing to
  // check, so approving Nov 1 to 30 isn't held by empty weeks (client request, Dec 16 2026).
  const worked = new Set((await tx.selectDistinct({ date: executionView.date }).from(executionView)
    .where(and(eq(executionView.operationId, op.id), gte(executionView.date, from), lte(executionView.date, to), ne(executionView.status, 'off')))).map((r) => r.date));
  const missingReport = dates.filter((d) => worked.has(d) && !imports.some((i) => i.start && i.end && weekStart(i.start) <= d && addDays(weekStart(i.end), 6) >= d));
  return { openExceptions: openRows.filter((r) => inDates.has(r.date)).length, openDates, missingReport };
}

export async function dayApprovalState(tx: Tx, actor: Actor, input: { operation: string; from: string; to: string }) {
  assertCan(actor, 'payroll.view');
  const op = await getOperation(tx, input.operation);
  const dates = datesOf(input.from, input.to);
  const { rows, approved, pending } = await datesState(tx, op.id, dates);
  const blockers = pending.length ? await blockersFor(tx, op, pending) : { openExceptions: 0, openDates: [] as string[], missingReport: [] as string[] };
  const paid = [...new Set(rows.filter((r) => r.runId).map((r) => r.date))].sort();
  const last = rows.length ? (await tx.select({ at: approvedDays.approvedAt, by: users.name }).from(approvedDays).leftJoin(users, eq(users.id, approvedDays.approvedBy))
    .where(and(eq(approvedDays.operationId, op.id), gte(approvedDays.date, input.from), lte(approvedDays.date, input.to))).orderBy(asc(approvedDays.approvedAt)))[0] : null;
  const owner = can(actor.role, 'payroll.approve');
  // People on a daily list with no driver code: approving is allowed, but they aren't paid those days, so the
  // button asks first (client request, Dec 9 2026).
  const noCode = op.driverSource === 'daily_list' && pending.length ? await withoutCode(tx, op.id, pending) : [];
  return {
    days: dates.length, approved, pending, noCode,
    blockers, canApprove: owner && pending.length > 0 && blockers.openExceptions === 0 && blockers.missingReport.length === 0,
    canUndo: owner && rows.length > 0 && paid.length === 0, paid,
    approvedBy: last?.by ?? null, approvedAt: last?.at?.toISOString() ?? null, owner,
  };
}

/**
 * Approves every day of the range not approved yet; refused while a difference is open or a report is missing.
 * On a day where only some people were approved, the others are approved one by one.
 */
export async function approveDays(tx: Tx, actor: Actor, input: { operation: string; from: string; to: string }) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  const dates = datesOf(input.from, input.to);
  const { pending, missing } = await datesState(tx, op.id, dates);
  if (!pending.length) return { approved: 0 };
  const b = await blockersFor(tx, op, pending);
  if (b.openExceptions) throw new RuleError('open_exceptions');
  if (b.missingReport.length) throw new RuleError('missing_report');
  const values = pending.flatMap((date) => missing.has(date)
    ? missing.get(date)!.map((payeeId) => ({ operationId: op.id, date, payeeId, approvedBy: actor.userId! }))
    : [{ operationId: op.id, date, approvedBy: actor.userId! }]);
  const rows = await tx.insert(approvedDays).values(values).returning();
  await audit(tx, rows.map((r) => ({ table: 'approved_days', recordId: r.id, action: 'approve' as const, after: r, userId: actor.userId, source: actor.source })));
  return { approved: pending.length };
}

/**
 * Approves some people's days only (client request, Dec 16 2026: pay those, the rest stays for later). A day
 * approved whole is split into one row per person first, so each can be paid on its own. Refused on a day with
 * an open difference or without the client's report.
 */
export async function approvePersonDays(tx: Tx, actor: Actor, input: { operation: string; items: { date: string; payeeId: string }[] }) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  const dates = [...new Set(input.items.map((i) => i.date))].sort();
  if (!dates.length) throw new RuleError('nothing_to_pay');
  datesOf(dates[0]!, dates.at(-1)!);
  const b = await blockersFor(tx, op, dates);
  if (b.openExceptions) throw new RuleError('open_exceptions');
  if (b.missingReport.length) throw new RuleError('missing_report');
  const rows = (await approvalRows(tx, op.id, dates[0]!, dates.at(-1)!)).filter((r) => dates.includes(r.date));
  const workers = await workersOn(tx, op.id, dates);
  const trail: Parameters<typeof audit>[1] = [];
  for (const date of dates) {
    const wanted = new Set(input.items.filter((i) => i.date === date).map((i) => i.payeeId));
    const whole = rows.find((r) => r.date === date && !r.payeeId);
    const own = new Set(rows.filter((r) => r.date === date && r.payeeId).map((r) => r.payeeId!));
    if (rows.some((r) => r.date === date && r.runId && (!r.payeeId || wanted.has(r.payeeId)))) throw new RuleError('dates_already_paid');
    let add = [...wanted].filter((p) => !own.has(p));
    if (whole) {
      // The whole day was approved: it stays approved for everyone, now person by person.
      const [gone] = await tx.delete(approvedDays).where(eq(approvedDays.id, whole.id)).returning();
      trail.push({ table: 'approved_days', recordId: whole.id, action: 'delete', before: gone, after: null, userId: actor.userId, source: actor.source });
      add = [...new Set([...(workers.get(date) ?? []), ...wanted])];
    }
    if (!add.length) continue;
    const inserted = await tx.insert(approvedDays).values(add.map((payeeId) => ({ operationId: op.id, date, payeeId, approvedBy: actor.userId! }))).returning();
    for (const r of inserted) trail.push({ table: 'approved_days', recordId: r.id, action: 'approve', after: r, userId: actor.userId, source: actor.source });
  }
  if (trail.length) await audit(tx, trail);
  return { approved: input.items.length };
}

/** Takes the approval back (owner), only while none of those days is in an approved or paid payroll. */
export async function unapproveDays(tx: Tx, actor: Actor, input: { operation: string; from: string; to: string }) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  datesOf(input.from, input.to);
  const rows = await approvalRows(tx, op.id, input.from, input.to);
  if (!rows.length) return { removed: 0 };
  if (rows.some((r) => r.runId)) throw new RuleError('period_locked');
  const removed = await tx.delete(approvedDays).where(inArray(approvedDays.id, rows.map((r) => r.id))).returning();
  await audit(tx, removed.map((r) => ({ table: 'approved_days', recordId: r.id, action: 'delete' as const, before: r, after: null, userId: actor.userId, source: actor.source })));
  return { removed: new Set(removed.map((r) => r.date)).size };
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
