import { createDb, type Tx } from '~/db/client';
import type { Actor } from '~/server/actor';
import type { Role } from '~/domain/permissions';

class Rollback extends Error {}
const database = createDb();

/** Runs `fn` in a transaction that is always rolled back, so tests leave the dev database untouched. */
export async function withRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let result: T;
  try {
    await database.transaction(async (tx) => {
      result = await fn(tx);
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return result!;
}

export const actorAs = (role: Role, userId: string | null = null): Actor => ({ userId, role, name: role, locale: 'en', source: 'portal' });
export const ALL_ROLES: Role[] = ['owner', 'dispatcher', 'finance', 'viewer'];

import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { and, inArray } from 'drizzle-orm';
import { approvedDays, claims, exceptions, payAdjustments, otherRevenues, operations, paymentAllocations, paymentsReceived, payPeriods, payrollLines, payrollRuns, reportImportRows, reportImports, routeExecutions, settlementLines, workRecords } from '~/db/schema';

/** Work records and pay adjustments of an operation (they hang from its executions). */
async function clearWork(tx: Tx, operationId: string) {
  const ex = tx.select({ id: routeExecutions.id }).from(routeExecutions).where(eq(routeExecutions.operationId, operationId));
  await tx.delete(workRecords).where(inArray(workRecords.executionId, ex));
  await tx.delete(payAdjustments).where(inArray(payAdjustments.executionId, ex));
}

export const HOVERSHIP_CSV = readFileSync(new URL('../../docs/seed/hovership_details_jun2026.csv', import.meta.url), 'utf8');

/** Inside a rolled-back test transaction: start from an empty Hovership operation even if the dev seed loaded data. */
export async function clearHovership(tx: Tx) {
  const [op] = await tx.select().from(operations).where(eq(operations.code, 'hovership'));
  // Exceptions and work point at runs and settlement lines, so they go first.
  await tx.delete(exceptions).where(eq(exceptions.operationId, op!.id));
  await clearWork(tx, op!.id);
  // Approved days point at the payments that paid them.
  await tx.delete(approvedDays).where(eq(approvedDays.operationId, op!.id));
  const periods = await tx.select({ id: payPeriods.id }).from(payPeriods).where(eq(payPeriods.operationId, op!.id));
  for (const p of periods) {
    const runs = await tx.select({ id: payrollRuns.id }).from(payrollRuns).where(eq(payrollRuns.payPeriodId, p.id));
    for (const r of runs) await tx.delete(payrollLines).where(eq(payrollLines.runId, r.id));
    await tx.delete(payrollRuns).where(eq(payrollRuns.payPeriodId, p.id));
  }
  await tx.delete(payPeriods).where(eq(payPeriods.operationId, op!.id));
  await clearSettlements(tx, op!.id);
  // Other revenue (STEM) points at the days, so it goes before them.
  await tx.delete(otherRevenues).where(eq(otherRevenues.operationId, op!.id));
  await tx.delete(routeExecutions).where(eq(routeExecutions.operationId, op!.id));
  await tx.delete(reportImportRows).where(inArray(reportImportRows.importId, tx.select({ id: reportImports.id }).from(reportImports).where(eq(reportImports.operationId, op!.id))));
  await tx.delete(reportImports).where(eq(reportImports.operationId, op!.id));
  return op!;
}

export const TFORCE_CSV = readFileSync(new URL('../../docs/seed/tforce_pieces_jun2026.csv', import.meta.url), 'utf8');

/** Inside a rolled-back test transaction: remove T-Force report data but keep routes and the daily list. */
export async function clearTforceReports(tx: Tx) {
  const [op] = await tx.select().from(operations).where(eq(operations.code, 'tforce'));
  // Exceptions and work point at runs and settlement lines, so they go first.
  await tx.delete(exceptions).where(eq(exceptions.operationId, op!.id));
  await clearWork(tx, op!.id);
  // Approved days point at the payments that paid them.
  await tx.delete(approvedDays).where(eq(approvedDays.operationId, op!.id));
  const periods = await tx.select({ id: payPeriods.id }).from(payPeriods).where(eq(payPeriods.operationId, op!.id));
  for (const p of periods) {
    const runs = await tx.select({ id: payrollRuns.id }).from(payrollRuns).where(eq(payrollRuns.payPeriodId, p.id));
    for (const r of runs) await tx.delete(payrollLines).where(eq(payrollLines.runId, r.id));
    await tx.delete(payrollRuns).where(eq(payrollRuns.payPeriodId, p.id));
  }
  await tx.delete(payPeriods).where(eq(payPeriods.operationId, op!.id));
  await clearSettlements(tx, op!.id);
  // Days only the report knew about go; the daily list stays (it may still point at the import it fixed).
  await tx.delete(routeExecutions).where(and(eq(routeExecutions.operationId, op!.id), eq(routeExecutions.source, 'client_report')));
  await tx.update(routeExecutions).set({ importId: null }).where(eq(routeExecutions.operationId, op!.id));
  await tx.delete(reportImportRows).where(inArray(reportImportRows.importId, tx.select({ id: reportImports.id }).from(reportImports).where(eq(reportImports.operationId, op!.id))));
  await tx.delete(reportImports).where(eq(reportImports.operationId, op!.id));
  return op!;
}

/** Settlement lines, their claims and the payments allocated to them, for one operation. */
async function clearSettlements(tx: Tx, operationId: string) {
  const lines = await tx.select({ id: settlementLines.id }).from(settlementLines).where(eq(settlementLines.operationId, operationId));
  for (const l of lines) {
    await tx.delete(paymentAllocations).where(eq(paymentAllocations.settlementLineId, l.id));
    await tx.delete(claims).where(eq(claims.settlementLineId, l.id));
  }
  await tx.delete(settlementLines).where(eq(settlementLines.operationId, operationId));
  await tx.delete(paymentsReceived).where(eq(paymentsReceived.operationId, operationId));
}

import { and as andOp, eq as eqOp } from 'drizzle-orm';
import { routes as routesTable } from '~/db/schema';

/** Active T-Force routes right now (the dev database may have more than the 19 seeded ones). */
export async function activeTforceRouteCount(tx: Tx) {
  const [op] = await tx.select().from(operations).where(eqOp(operations.code, 'tforce'));
  return (await tx.select({ id: routesTable.id }).from(routesTable).where(andOp(eqOp(routesTable.operationId, op!.id), eqOp(routesTable.active, true)))).length;
}

/** A seeded driver by name or Hovership code, and a contractor by name (payee model, docs/db-model.md). */
export async function driverNamed(tx: Tx, fullName: string) {
  const { driverProfiles } = await import('~/server/people');
  return (await driverProfiles(tx, '2026-06-30')).find((d) => d.fullName === fullName)!;
}
export async function driverWithCode(tx: Tx, code: string) {
  const { driverProfiles } = await import('~/server/people');
  return (await driverProfiles(tx, '2026-06-30')).find((d) => d.hovershipCode === code)!;
}
export async function contractorNamed(tx: Tx, name: string) {
  const { contractorProfiles } = await import('~/server/people');
  return (await contractorProfiles(tx)).find((c) => c.name === name)!;
}

/**
 * A day starts empty (client request, Nov 28 2026): puts each driver code's usual person on the day, to confirm,
 * one line per person, as someone would by hand. For tests written around "the usual drivers on the list".
 */
export async function usualOnDay(tx: Tx, date: string, operation?: string) {
  const { loadDay, setRouteStatus } = await import('~/server/daily');
  const d = actorAs('dispatcher');
  const seen = new Set<string>();
  for (const r of (await loadDay(tx, d, date, operation)).rows) {
    const who = r.usual.driverId ?? r.usual.contractorId;
    if (!who || seen.has(who) || r.saved) continue;
    seen.add(who);
    await setRouteStatus(tx, d, { date, routeId: r.routeId, status: 'proposed' });
  }
}

/**
 * Approves the days from `from` to `to` (as the owner does on the review screens) and prepares a payment for
 * them; returns its run id. Pay what is approved (Dec 9 2026).
 */
export async function payDates(tx: Tx, owner: Actor, operation: string, from: string, to: string, includesEarlier = false) {
  const { approveDays } = await import('~/server/approvals');
  const { createPayment } = await import('~/server/payroll');
  // Approving needs a person behind it; tests that act as a bare role get one.
  if (!owner.userId) {
    const { users } = await import('~/db/schema');
    const [u] = await tx.insert(users).values({ zitadelSub: `test:pay-${crypto.randomUUID()}`, name: 'Owner', email: `pay-${crypto.randomUUID()}@test`, role: 'owner' }).returning();
    owner = { ...owner, userId: u!.id };
  }
  await approveDays(tx, owner, { operation, from, to });
  return (await createPayment(tx, owner, { operation, from, to, includesEarlier })).runId;
}
