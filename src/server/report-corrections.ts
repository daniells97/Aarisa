import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, or } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { approvedDays, contractors, drivers, exceptions, routeExecutions, routes, serviceTiers, serviceTypes, users, workRecords } from '~/db/schema';
import { weekStart } from '~/domain/dates';
import { can } from '~/domain/permissions';
import { assertCan, type Actor } from './actor';
import { audit, type AuditEntry } from './audit';
import { RuleError } from './errors';
import { assertNotLocked, getOperation, getOperationById } from './ops';
import { payeeNameMaps } from './people';
import { refreshWeeklyLines } from './settlements';
import { runWeeklyCheck } from './tforce';
import { claimBasis, openClaim, paidPerPiece } from './claims';

/**
 * The owner corrects a loaded report by hand (client request, Dec 9 2026): changes the pieces of one record
 * (a driver code or a driver on one day) or removes it. The report's own number is kept on the row, the change
 * says who made it, when and why, and the change log has it too. Pay and billing both follow the corrected
 * number. Approved or paid days can't be touched; a removed record can be restored.
 */

type Ref = { operation: string; date: string; route?: string; driverId?: string };

/** The execution a grid cell (T-Force: driver code and day) or a Hovership day (driver and day) stands for. */
async function executionOf(tx: Tx, ref: Ref) {
  const op = await getOperation(tx, ref.operation);
  const where = [eq(routeExecutions.operationId, op.id), eq(routeExecutions.date, ref.date), eq(routeExecutions.kind, 'route')];
  if (ref.route) {
    const [route] = await tx.select({ id: routes.id }).from(routes).where(and(eq(routes.operationId, op.id), eq(routes.code, ref.route)));
    if (!route) throw new RuleError('not_found');
    where.push(eq(routeExecutions.routeId, route.id));
  } else if (ref.driverId) {
    const [driver] = await tx.select({ payeeId: drivers.payeeId }).from(drivers).where(eq(drivers.id, ref.driverId));
    if (!driver) throw new RuleError('not_found');
    where.push(eq(routeExecutions.payeeId, driver.payeeId), isNull(routeExecutions.routeId));
  } else throw new RuleError('not_found');
  const [ex] = await tx.select().from(routeExecutions).where(and(...where));
  return { op, ex: ex ?? null };
}

const reportRows = (tx: Tx, executionId: string) =>
  tx.select().from(workRecords).where(and(eq(workRecords.executionId, executionId), eq(workRecords.source, 'client_report'), isNull(workRecords.extraJobId)));

async function dayLock(tx: Tx, operationId: string, date: string): Promise<'paid' | 'approved' | null> {
  const rows = await tx.select({ runId: approvedDays.payrollRunId }).from(approvedDays).where(and(eq(approvedDays.operationId, operationId), eq(approvedDays.date, date)));
  return rows.some((r) => r.runId) ? 'paid' : rows.length ? 'approved' : null;
}

async function userNames(tx: Tx, ids: (string | null)[]) {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map<string, string>();
  return new Map((await tx.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, list))).map((u) => [u.id, u.name]));
}

/** One record of the report as the correction screen shows it. */
export async function loadRecord(tx: Tx, actor: Actor, ref: Ref) {
  assertCan(actor, 'payroll.view');
  const { op, ex } = await executionOf(tx, ref);
  const rows = ex ? await reportRows(tx, ex.id) : [];
  const services = rows.length ? new Map((await tx.select().from(serviceTypes).where(inArray(serviceTypes.id, rows.map((r) => r.serviceTypeId)))).map((s) => [s.id, s])) : new Map();
  const tierIds = rows.map((r) => r.tierId).filter((x): x is string => !!x);
  const tiers = tierIds.length ? new Map((await tx.select().from(serviceTiers).where(inArray(serviceTiers.id, tierIds))).map((x) => [x.id, x])) : new Map();
  const corrected = rows.find((r) => r.correctedAt && !r.removedAt);
  const removed = rows.find((r) => r.removedAt);
  const names = await userNames(tx, [corrected?.correctedBy ?? null, removed?.removedBy ?? null]);
  const lock = await dayLock(tx, op.id, ref.date);
  return {
    executionId: ex?.id ?? null,
    lines: rows.map((r) => {
      const s = services.get(r.serviceTypeId);
      const tier = r.tierId ? tiers.get(r.tierId) : null;
      return { id: r.id, service: s?.name ?? '', serviceEs: s?.nameEs ?? s?.name ?? '', tier: tier?.name ?? null, unit: s?.unit ?? 'package', pieces: r.pieces, reportPieces: r.reportQuantity ?? r.pieces };
    }).sort((a, b) => a.service.localeCompare(b.service) || (a.tier ?? '').localeCompare(b.tier ?? '')),
    corrected: corrected ? { by: names.get(corrected.correctedBy!) ?? '', at: corrected.correctedAt!.toISOString(), note: corrected.correctionNote ?? '' } : null,
    removed: removed ? { by: names.get(removed.removedBy!) ?? '', at: removed.removedAt!.toISOString(), note: removed.removalNote ?? '' } : null,
    lock,
    canEdit: can(actor.role, 'reports.correct') && !lock && rows.length > 0,
    // Pieces corrected up on a report that says what the client pays: the difference can be claimed (money: owner only).
    claim: ex && can(actor.role, 'reports.correct') && can(actor.role, 'money.view') ? await correctionClaim(tx, ex.id, rows) : null,
  };
}

/**
 * What a hand correction leaves to claim (Dec 13 2026): the pieces added over the report's number, at what the
 * report paid a piece on that route-day. Only for reports that say what the client pays (T-Force's Payment).
 */
async function correctionClaim(tx: Tx, executionId: string, rows: (typeof workRecords.$inferSelect)[]) {
  const live = rows.filter((r) => !r.removedAt);
  const reported = live.reduce((s, r) => s + (r.reportQuantity ?? r.pieces), 0);
  const quantity = live.reduce((s, r) => s + Math.max(r.pieces - (r.reportQuantity ?? r.pieces), 0), 0);
  if (!quantity) return null;
  const perPiece = paidPerPiece(live.map((r) => ({ pieces: r.reportQuantity ?? r.pieces, reportedAmountCents: r.reportedAmountCents })));
  if (perPiece == null) return null;
  const [done] = await tx.select({ id: exceptions.id }).from(exceptions)
    .where(and(eq(exceptions.executionId, executionId), eq(exceptions.type, 'pieces_corrected'))).limit(1);
  return { reported, quantity, cents: quantity * perPiece, claimed: !!done };
}

/**
 * Claims to the client the pieces the owner added by hand: a claim line in Settlements, as "Ask T-Force" makes,
 * kept on a resolved exception of its own so the weekly check doesn't count it. Once per record.
 */
export async function claimCorrectedPieces(tx: Tx, actor: Actor, input: { executionId: string; note?: string | null }) {
  assertCan(actor, 'reports.correct');
  assertCan(actor, 'money.view');
  if (!actor.userId) throw new RuleError('forbidden');
  const [ex] = await tx.select().from(routeExecutions).where(eq(routeExecutions.id, input.executionId));
  if (!ex || !ex.routeId) throw new RuleError('not_found');
  const rows = await reportRows(tx, ex.id);
  const c = await correctionClaim(tx, ex.id, rows);
  if (!c) throw new RuleError('nothing_to_claim');
  if (c.claimed) throw new RuleError('already_claimed');
  const [route] = await tx.select({ code: routes.code }).from(routes).where(eq(routes.id, ex.routeId));
  const counted = c.reported + c.quantity;
  const [exc] = await tx.insert(exceptions).values({
    operationId: ex.operationId, periodStart: weekStart(ex.date), date: ex.date, routeId: ex.routeId, executionId: ex.id, type: 'pieces_corrected',
    details: { reported: c.reported, corrected: counted }, status: 'resolved', resolution: 'ask_client', resolvedBy: actor.userId, resolvedAt: new Date(),
  }).returning();
  await audit(tx, { table: 'exceptions', recordId: exc!.id, action: 'insert', after: exc, userId: actor.userId, source: actor.source });
  const note = input.note?.trim() || rows.find((r) => r.correctionNote)?.correctionNote || null;
  const { line } = await openClaim(tx, actor, exc!, await claimBasis(tx, exc!), {
    claimQuantity: c.quantity, claimCents: c.cents, note,
    reference: `${route?.code ?? ''} ${ex.date}: ${c.reported} pieces reported, ${counted} counted`,
  });
  return { settlementLineId: line.id, quantity: c.quantity, cents: c.cents };
}

/** The record's report rows, checked for a change: the owner's, on a day not approved or paid. */
async function editable(tx: Tx, actor: Actor, executionId: string) {
  assertCan(actor, 'reports.correct');
  if (!actor.userId) throw new RuleError('forbidden');
  const [ex] = await tx.select().from(routeExecutions).where(eq(routeExecutions.id, executionId));
  if (!ex) throw new RuleError('not_found');
  const op = await getOperationById(tx, ex.operationId);
  await assertNotLocked(tx, op, ex.date);
  const rows = await reportRows(tx, ex.id);
  if (!rows.length) throw new RuleError('not_found');
  return { ex, op, rows, userId: actor.userId };
}

const noteOf = (note: string) => {
  const n = note.trim();
  if (!n) throw new RuleError('reason_required');
  return n.slice(0, 500);
};

/** The week's check and expected payment follow the new numbers. */
async function afterChange(tx: Tx, actor: Actor, op: { code: string; driverSource: string }, date: string) {
  const week = weekStart(date);
  if (op.driverSource === 'daily_list') await runWeeklyCheck(tx, actor, op.code, week);
  await refreshWeeklyLines(tx, actor, op.code, [week]);
}

/** New pieces for the record's lines. A line set back to the report's number is no longer a correction. */
export async function correctRecord(tx: Tx, actor: Actor, input: { executionId: string; lines: { id: string; pieces: number }[]; note: string }) {
  const { ex, op, rows, userId } = await editable(tx, actor, input.executionId);
  const note = noteOf(input.note);
  if (rows.some((r) => r.removedAt)) throw new RuleError('record_removed');
  const trail: AuditEntry[] = [];
  const now = new Date();
  for (const line of input.lines) {
    const w = rows.find((r) => r.id === line.id);
    if (!w) throw new RuleError('not_found');
    if (!Number.isInteger(line.pieces) || line.pieces < 0 || line.pieces > 100_000) throw new RuleError('invalid_quantity');
    if (line.pieces === w.pieces) continue;
    const report = w.reportQuantity ?? w.pieces;
    const back = line.pieces === report;
    const [after] = await tx.update(workRecords).set(back
      ? { pieces: line.pieces, reportQuantity: null, correctedBy: null, correctedAt: null, correctionNote: null, updatedAt: now }
      : { pieces: line.pieces, reportQuantity: report, correctedBy: userId, correctedAt: now, correctionNote: note, updatedAt: now })
      .where(eq(workRecords.id, w.id)).returning();
    trail.push({ table: 'work_records', recordId: w.id, action: 'update', before: w, after, userId, source: actor.source });
  }
  if (!trail.length) throw new RuleError('nothing_changed');
  // The reason travels with every corrected line of the record, also those not changed this time.
  await tx.update(workRecords).set({ correctionNote: note }).where(and(eq(workRecords.executionId, ex.id), isNotNull(workRecords.correctedAt)));
  await audit(tx, trail);
  await afterChange(tx, actor, op, ex.date);
}

/** Every line of the record back to what the report said. */
export async function undoCorrection(tx: Tx, actor: Actor, input: { executionId: string }) {
  const { ex, op, rows, userId } = await editable(tx, actor, input.executionId);
  const trail: AuditEntry[] = [];
  const now = new Date();
  for (const w of rows.filter((r) => r.reportQuantity != null)) {
    const [after] = await tx.update(workRecords).set({ pieces: w.reportQuantity!, reportQuantity: null, correctedBy: null, correctedAt: null, correctionNote: null, updatedAt: now })
      .where(eq(workRecords.id, w.id)).returning();
    trail.push({ table: 'work_records', recordId: w.id, action: 'undo', before: w, after, userId, source: actor.source });
  }
  if (!trail.length) throw new RuleError('nothing_changed');
  await audit(tx, trail);
  await afterChange(tx, actor, op, ex.date);
}

/** Take the record out: it isn't paid or billed, and the T-Force check sees the day without the report's pieces. */
export async function removeRecord(tx: Tx, actor: Actor, input: { executionId: string; note: string }) {
  const { ex, op, rows, userId } = await editable(tx, actor, input.executionId);
  const note = noteOf(input.note);
  const trail: AuditEntry[] = [];
  const now = new Date();
  for (const w of rows.filter((r) => !r.removedAt)) {
    const [after] = await tx.update(workRecords).set({ removedBy: userId, removedAt: now, removalNote: note, updatedAt: now }).where(eq(workRecords.id, w.id)).returning();
    trail.push({ table: 'work_records', recordId: w.id, action: 'delete', before: w, after, userId, source: actor.source });
  }
  if (!trail.length) throw new RuleError('nothing_changed');
  await audit(tx, trail);
  await afterChange(tx, actor, op, ex.date);
}

/** A removed record back as it was (with any correction it had). */
export async function restoreRecord(tx: Tx, actor: Actor, input: { executionId: string }) {
  const { ex, op, rows, userId } = await editable(tx, actor, input.executionId);
  const trail: AuditEntry[] = [];
  const now = new Date();
  for (const w of rows.filter((r) => r.removedAt)) {
    const [after] = await tx.update(workRecords).set({ removedBy: null, removedAt: null, removalNote: null, updatedAt: now }).where(eq(workRecords.id, w.id)).returning();
    trail.push({ table: 'work_records', recordId: w.id, action: 'undo', before: w, after, userId, source: actor.source });
  }
  if (!trail.length) throw new RuleError('nothing_changed');
  await audit(tx, trail);
  await afterChange(tx, actor, op, ex.date);
}

/** Records of the dates changed by hand, newest first: for the marks in the grids and the list under them. */
export async function editsBetween(tx: Tx, operationId: string, from: string, to: string) {
  const rows = await tx.select({ w: workRecords, date: routeExecutions.date, routeId: routeExecutions.routeId, payeeId: routeExecutions.payeeId })
    .from(workRecords).innerJoin(routeExecutions, eq(routeExecutions.id, workRecords.executionId))
    .where(and(eq(routeExecutions.operationId, operationId), gte(routeExecutions.date, from), lte(routeExecutions.date, to),
      eq(workRecords.source, 'client_report'), or(isNotNull(workRecords.correctedAt), isNotNull(workRecords.removedAt))))
    .orderBy(asc(routeExecutions.date));
  if (!rows.length) return [];
  const codes = new Map((await tx.select({ id: routes.id, code: routes.code }).from(routes).where(eq(routes.operationId, operationId))).map((r) => [r.id, r.code]));
  const payees = await payeeNameMaps(tx);
  const driverOf = new Map((await tx.select({ id: drivers.id, payeeId: drivers.payeeId }).from(drivers)).map((d) => [d.payeeId, d.id]));
  const contractorOf = new Map((await tx.select({ id: contractors.id, payeeId: contractors.payeeId }).from(contractors)).map((c) => [c.payeeId, c.id]));
  const names = await userNames(tx, rows.flatMap((r) => [r.w.correctedBy, r.w.removedBy]));
  const byExecution = new Map<string, typeof rows>();
  for (const r of rows) byExecution.set(r.w.executionId, [...(byExecution.get(r.w.executionId) ?? []), r]);
  return [...byExecution.entries()].map(([executionId, list]) => {
    const first = list[0]!;
    const removed = list.find((r) => r.w.removedAt);
    const driverId = first.payeeId ? driverOf.get(first.payeeId) ?? null : null;
    const corrected = list.filter((r) => r.w.correctedAt);
    const who = removed ? removed.w.removedBy : corrected[0]?.w.correctedBy ?? null;
    const at = removed ? removed.w.removedAt! : corrected.reduce((m, r) => (r.w.correctedAt! > m ? r.w.correctedAt! : m), corrected[0]!.w.correctedAt!);
    return {
      executionId, date: first.date, route: first.routeId ? codes.get(first.routeId) ?? null : null, driverId,
      payee: driverId ? payees.driver.get(driverId) ?? null : first.payeeId && contractorOf.has(first.payeeId) ? payees.contractor.get(contractorOf.get(first.payeeId)!) ?? null : null,
      kind: removed ? 'removed' as const : 'corrected' as const,
      reportPieces: list.reduce((s, r) => s + (r.w.reportQuantity ?? r.w.pieces), 0),
      pieces: removed ? 0 : list.reduce((s, r) => s + r.w.pieces, 0),
      by: who ? names.get(who) ?? '' : '', at: at.toISOString(),
      note: (removed ? removed.w.removalNote : corrected[0]?.w.correctionNote) ?? '',
    };
  }).sort((a, b) => b.at.localeCompare(a.at));
}
