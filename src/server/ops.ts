import { and, asc, eq, gte, inArray, isNotNull, lte } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { approvedDays, operations, rates, reportImports, serviceTiers, serviceTypes } from '~/db/schema';
import { type PayCycle } from '~/domain/periods';
import { daysBetween } from '~/domain/dates';
import { type RateRow } from '~/domain/rates';
import { RuleError } from './errors';

export async function getOperation(tx: Tx, code: string) {
  const [op] = await tx.select().from(operations).where(eq(operations.code, code));
  if (!op) throw new RuleError('operation_missing');
  return { ...op, payCycle: op.payCycle as PayCycle };
}

export type Operation = Awaited<ReturnType<typeof getOperation>>;

export async function getOperationById(tx: Tx, id: string) {
  const [op] = await tx.select().from(operations).where(eq(operations.id, id));
  if (!op) throw new RuleError('operation_missing');
  return { ...op, payCycle: op.payCycle as PayCycle };
}

/** Active contracts, oldest first. */
export async function listOperations(tx: Tx, opts: { withClosed?: boolean } = {}) {
  return (await tx.select().from(operations).where(opts.withClosed ? undefined : eq(operations.active, true)).orderBy(asc(operations.createdAt), asc(operations.code)))
    .map((op) => ({ ...op, payCycle: op.payCycle as PayCycle }));
}

/**
 * The contract a screen works on: the one asked for, else the first active one whose drivers come from
 * the given source (Today's drivers and extra jobs use the daily list; the weekly report the client report).
 */
export async function operationFor(tx: Tx, code: string | undefined, source: 'daily_list' | 'report_code') {
  if (code) return getOperation(tx, code);
  const op = (await listOperations(tx)).find((o) => o.driverSource === source);
  if (!op) throw new RuleError('operation_missing');
  return op;
}

export async function serviceIds(tx: Tx, operationId: string) {
  const rows = await tx.select().from(serviceTypes).where(eq(serviceTypes.operationId, operationId));
  return Object.fromEntries(rows.map((s) => [s.code, s.id])) as Record<string, string>;
}

/** Rate rows of some services, in the shape the rate rules read. */
export async function rateRows(tx: Tx, serviceTypeIds: string[]): Promise<RateRow[]> {
  if (!serviceTypeIds.length) return [];
  return tx.select({
    id: rates.id, serviceTypeId: rates.serviceTypeId, tierId: rates.tierId, payeeId: rates.payeeId,
    side: rates.side, rateCents: rates.rateCents, effectiveFrom: rates.effectiveFrom,
  }).from(rates).where(inArray(rates.serviceTypeId, serviceTypeIds));
}

/** Tiers of a service by code (T1, T2…), including retired ones that old records still use. */
export async function tierIdsByCode(tx: Tx, serviceTypeId: string) {
  const rows = await tx.select().from(serviceTiers).where(eq(serviceTiers.serviceTypeId, serviceTypeId));
  return new Map(rows.map((t) => [t.code, t.id]));
}

/** Whether every day from `from` to `to` is paid (rule 3: a paid day never changes). */
export async function allDaysPaid(tx: Tx, operationId: string, from: string, to: string) {
  const rows = await tx.select({ date: approvedDays.date }).from(approvedDays)
    .where(and(eq(approvedDays.operationId, operationId), gte(approvedDays.date, from), lte(approvedDays.date, to), isNotNull(approvedDays.payrollRunId)));
  return rows.length === daysBetween(from, to) + 1;
}

export async function assertNotLocked(tx: Tx, op: { id: string; cycleAnchor: string; payCycle: PayCycle; active?: boolean; endDate?: string | null }, date: string) {
  // A closed contract takes no work after its last day (corrections up to that day still go in).
  if (op.active === false && (!op.endDate || date > op.endDate)) throw new RuleError('contract_closed');
  // Rule 3: an approved day is locked; a paid one for good (the owner takes the approval back while unpaid).
  const [ok] = await tx.select({ runId: approvedDays.payrollRunId }).from(approvedDays).where(and(eq(approvedDays.operationId, op.id), eq(approvedDays.date, date))).limit(1);
  if (ok?.runId) throw new RuleError('period_locked');
  if (ok) throw new RuleError('day_approved');
}

/**
 * Whether a day is already in the weekly cross-check (the client's report for it is loaded), so a change
 * there can move exceptions and pay: the day screens ask a second time (Dec 8 2026).
 */
export async function dayPayrollState(tx: Tx, op: { id: string }, date: string) {
  const [imp] = await tx.select({ id: reportImports.id }).from(reportImports)
    .where(and(eq(reportImports.operationId, op.id), lte(reportImports.periodStart, date), gte(reportImports.periodEnd, date), inArray(reportImports.status, ['done', 'partial']))).limit(1);
  return { crossed: !!imp };
}
