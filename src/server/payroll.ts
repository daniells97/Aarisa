import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { executionView, exceptions, payAdjustments, payPeriods, payees, payrollLines, payrollRuns, users, workRecords, workView } from '~/db/schema';
import { addDays, todayLA } from '~/domain/dates';
import { can } from '~/domain/permissions';
import { buildRun, payeeKey, payrollCsv, type Blocker, type PayrollTotals, type RunItem } from '~/domain/payroll';
import { rateFor } from '~/domain/rates';
import { periodFor, periodsFor } from '~/domain/periods';
import { assertCan, type Actor } from './actor';
import { audit, type AuditEntry } from './audit';
import { RuleError } from './errors';
import { adjustmentsByExecution } from './adjustments';
import { getOperation, listOperations, type Operation } from './ops';
import { otherRevenueTotal } from './revenue';
import { counts, valuationContext } from './valuation';
import { lateCorrections } from './claims';
import { payeeIdOf, payeeIdsByKey, payeeRefs } from './executions';
import { contractorProfiles, driverProfiles } from './people';

// Payroll runs (spec §5.5, rule 3). A run is identified as `<operation>-<period start>`;
// rows in payroll_runs exist once a run has been approved.

export const REOPEN_HOURS = 24;
export type RunStatus = 'draft' | 'ready' | 'approved' | 'reopened' | 'paid';

/** `<operation>-<period start>` for a regular run; `<operation>-x<pay period id>` for a special one. */
export function parseRunId(runId: string) {
  let m = /^([a-z0-9_]+)-(\d{4}-\d{2}-\d{2})$/.exec(runId);
  if (m) return { operation: m[1]!, start: m[2]!, specialId: null as string | null };
  m = /^([a-z0-9_]+)-x([0-9a-f-]{36})$/.exec(runId);
  if (m) return { operation: m[1]!, start: '', specialId: m[2]! };
  throw new RuleError('not_found');
}

async function storedRun(tx: Tx, operationId: string, start: string) {
  const [row] = await tx.select({ period: payPeriods, run: payrollRuns }).from(payPeriods)
    .leftJoin(payrollRuns, eq(payrollRuns.payPeriodId, payPeriods.id))
    .where(and(eq(payPeriods.kind, 'regular'), eq(payPeriods.operationId, operationId), eq(payPeriods.startDate, start)));
  return row;
}

type SpecialPeriod = typeof payPeriods.$inferSelect;

/** Special pay periods (any dates, for everyone or one person) that touch the dates. */
async function specialPeriods(tx: Tx, operationId: string, from: string, to: string) {
  return tx.select().from(payPeriods)
    .where(and(eq(payPeriods.operationId, operationId), eq(payPeriods.kind, 'special'), lte(payPeriods.startDate, to), gte(payPeriods.endDate, from)));
}

/** The run behind an id, regular or special, with its live numbers and what was stored at approval. */
async function resolveRun(tx: Tx, runId: string) {
  const id = parseRunId(runId);
  const op = await getOperation(tx, id.operation);
  if (id.specialId) {
    const [period] = await tx.select().from(payPeriods).where(and(eq(payPeriods.id, id.specialId), eq(payPeriods.operationId, op.id), eq(payPeriods.kind, 'special')));
    if (!period) throw new RuleError('not_found');
    const [run] = await tx.select().from(payrollRuns).where(eq(payrollRuns.payPeriodId, period.id));
    return { op, live: await computeSpecial(tx, op, period), stored: { period, run: run ?? null }, special: period };
  }
  return { op, live: await computeLive(tx, op, id.start), stored: await storedRun(tx, op.id, id.start), special: null };
}

/** Values copied onto a work record when its run is approved (spec §4). */
interface Snapshot {
  record: typeof workView.$inferSelect;
  values: { clientRateCents: number | null; driverRateCents: number | null; driverPayCents: number; revenueCents: number };
}

/** Previous approved run's payees, to spot new drivers or contractors. */
async function previousPayees(tx: Tx, operationId: string, start: string) {
  const [prev] = await tx.select({ runId: payrollRuns.id }).from(payrollRuns).innerJoin(payPeriods, eq(payrollRuns.payPeriodId, payPeriods.id))
    .where(and(eq(payPeriods.operationId, operationId), sql`${payPeriods.startDate} < ${start}`, inArray(payrollRuns.status, ['approved', 'paid'])))
    .orderBy(desc(payPeriods.startDate)).limit(1);
  if (!prev) return null;
  const lines = await tx.select({ payeeId: payrollLines.payeeId }).from(payrollLines).where(eq(payrollLines.runId, prev.runId));
  const refs = await payeeRefs(tx);
  return lines.map((l) => payeeKey(refs.get(l.payeeId)!));
}

async function openExceptionCount(tx: Tx, operationId: string, from: string, to: string) {
  const [open] = await tx.select({ n: sql<number>`count(*)::int` }).from(exceptions)
    .where(and(eq(exceptions.operationId, operationId), eq(exceptions.status, 'open'), gte(exceptions.date, from), lte(exceptions.date, to)));
  return open?.n ?? 0;
}

/**
 * Live run for any contract and its own pay cycle (rule 8): one item per execution of a payee in the
 * period. Route executions pay pieces × the payee rate valid that day (a special rate first) plus their
 * pay adjustments (bonuses); extra executions pay each job at its agreed amount and are not route days.
 * Executions with no payee (not our route) are not paid. Other revenue (STEM) only enters profit.
 */
async function computeLive(tx: Tx, op: Operation, start: string) {
  const period = periodFor(op.cycleAnchor, op.payCycle, start);
  if (period.start !== start) throw new RuleError('not_found');
  const weeks = op.payCycle === 'biweekly' ? [period.start, addDays(period.start, 7)] : [period.start];
  // Days paid in a special run (for everyone, or for one person) leave the regular run.
  return computeCore(tx, op, period, { exclude: await specialPeriods(tx, op.id, period.start, period.end), payeeId: null, weeks, regular: true });
}

/** A special run: the dates the owner chose, for everyone or one person, with the same rules as a regular one. */
async function computeSpecial(tx: Tx, op: Operation, sp: SpecialPeriod) {
  const period = { start: sp.startDate, end: sp.endDate };
  const weeks: string[] = [];
  for (let w = periodFor(op.cycleAnchor, 'weekly', period.start).start; w <= period.end; w = addDays(w, 7)) weeks.push(w);
  return computeCore(tx, op, period, { exclude: [], payeeId: sp.payeeId, weeks, regular: false, periodId: sp.id });
}

async function computeCore(tx: Tx, op: Operation, period: { start: string; end: string }, opts: { exclude: SpecialPeriod[]; payeeId: string | null; weeks: string[]; regular: boolean; periodId?: string }) {
  const excluded = (e: { date: string; payeeId: string | null }) =>
    opts.exclude.some((x) => e.date >= x.startDate && e.date <= x.endDate && (!x.payeeId || x.payeeId === e.payeeId));
  const ctx = await valuationContext(tx, op.id);
  const executions = await tx.select().from(executionView).where(and(eq(executionView.operationId, op.id), gte(executionView.date, period.start), lte(executionView.date, period.end)));
  const records = await tx.select().from(workView).where(and(eq(workView.operationId, op.id), gte(workView.date, period.start), lte(workView.date, period.end)));
  const adjustments = await adjustmentsByExecution(tx, executions.map((e) => e.id));
  const workOf = new Map<string, (typeof records)[number][]>();
  for (const w of records) workOf.set(w.executionId, [...(workOf.get(w.executionId) ?? []), w]);

  const items: RunItem[] = [];
  const snapshots: Snapshot[] = [];
  const mine: typeof executions = [];
  for (const e of executions.sort((a, b) => a.date.localeCompare(b.date))) {
    if (!e.payeeId) continue;
    if (opts.payeeId && e.payeeId !== opts.payeeId) continue;
    if (excluded(e)) continue;
    mine.push(e);
    const payee = { driverId: e.payeeDriverId, contractorId: e.payeeContractorId };
    const work = workOf.get(e.id) ?? [];
    if (e.kind === 'extra') {
      // An extra job pays the amount agreed for it.
      for (const w of work) {
        const pay = w.pieces * (w.driverRateCents ?? 0), revenue = w.pieces * (w.clientRateCents ?? 0);
        items.push({ ...payee, date: e.date, packages: 0, stops: 0, bonusCents: 0, extraJob: true, payCents: pay, revenueCents: revenue, missingRate: false });
        snapshots.push({ record: w, values: { clientRateCents: w.clientRateCents, driverRateCents: w.driverRateCents, driverPayCents: pay, revenueCents: revenue } });
      }
      continue;
    }
    const bonus = adjustments.get(e.id) ?? 0;
    if (!work.length && !bonus) continue;
    let pay = 0, revenue = 0, missing = false;
    for (const w of work) {
      const r = rateFor(ctx.rows, w.serviceTypeId, w.tierId, e.payeeId, w.date);
      if (!r.ok) { missing = true; continue; }
      pay += w.pieces * r.driverCents;
      revenue += w.pieces * (r.clientCents ?? 0);
      snapshots.push({ record: w, values: { clientRateCents: r.clientCents, driverRateCents: r.driverCents, driverPayCents: w.pieces * r.driverCents, revenueCents: w.pieces * (r.clientCents ?? 0) } });
    }
    const c = counts(ctx, work.map((w) => ({ serviceTypeId: w.serviceTypeId, tierId: w.tierId, quantity: w.pieces })));
    items.push({ ...payee, date: e.date, packages: c.packages, stops: c.stops, bonusCents: bonus, payCents: pay + bonus, revenueCents: revenue, missingRate: missing });
  }

  // Corrections decided after their week was approved (an accepted claim) are paid in this period.
  const refs = await payeeRefs(tx);
  // Late corrections and loan deductions of this period (a special run has its own).
  const adjs = opts.regular ? await lateCorrections(tx, op.id, period.start)
    : opts.periodId ? await tx.select().from(payAdjustments).where(and(eq(payAdjustments.payPeriodId, opts.periodId), eq(payAdjustments.status, 'confirmed'))) : [];
  for (const a of adjs) {
    const payee = refs.get(a.payeeId);
    if (!payee) continue;
    items.push({ ...payee, date: period.start, packages: 0, stops: 0, bonusCents: 0, payCents: Number(a.amountCents), revenueCents: 0, missingRate: false, correction: true });
  }

  const weeks = opts.weeks;
  const reported = await tx.selectDistinct({ date: workView.date }).from(workView)
    .where(and(eq(workView.operationId, op.id), eq(workView.source, 'client_report'), gte(workView.date, weeks[0]!), lte(workView.date, addDays(weeks.at(-1)!, 6))));
  const covered = weeks.filter((w) => reported.some((r) => r.date >= w && r.date <= addDays(w, 6)));
  // Other revenue (profit only): a special run for everyone takes its days; one for a person takes none.
  let otherCents = 0;
  if (opts.regular) {
    otherCents = await otherRevenueTotal(tx, op.id, period.start, period.end);
    for (const x of opts.exclude.filter((x) => !x.payeeId)) {
      otherCents -= await otherRevenueTotal(tx, op.id, x.startDate > period.start ? x.startDate : period.start, x.endDate < period.end ? x.endDate : period.end);
    }
  } else if (!opts.payeeId) otherCents = await otherRevenueTotal(tx, op.id, period.start, period.end);
  let openCount = 0;
  if (op.blocksPayrollOnExceptions) {
    if (opts.payeeId) {
      // One person's settlement waits only for the differences on that person's days.
      const keys = new Set(mine.map((e) => `${e.routeId}|${e.date}`));
      const open = await tx.select({ routeId: exceptions.routeId, date: exceptions.date }).from(exceptions)
        .where(and(eq(exceptions.operationId, op.id), eq(exceptions.status, 'open'), gte(exceptions.date, period.start), lte(exceptions.date, period.end)));
      openCount = open.filter((x) => keys.has(`${x.routeId}|${x.date}`)).length;
    } else openCount = await openExceptionCount(tx, op.id, period.start, period.end);
  }
  const result = buildRun({
    items, otherRevenueCents: otherCents, expectedWeeks: weeks, coveredWeeks: covered,
    openExceptions: openCount,
    previousPayees: opts.regular ? await previousPayees(tx, op.id, period.start) : null,
  });
  const snapshotsFn = (): Snapshot[] => {
    if (items.some((i) => i.missingRate)) throw new RuleError('run_not_ready');
    return snapshots;
  };
  return { period, weeks, covered, items, snapshots: snapshotsFn, ...result };
}

async function payeeInfo(tx: Tx, keys: string[]) {
  const driverIds = keys.filter((k) => k.startsWith('d:')).map((k) => k.slice(2));
  const contractorIds = keys.filter((k) => k.startsWith('c:')).map((k) => k.slice(2));
  const map = new Map<string, { name: string; code: string; contractor: boolean }>();
  if (driverIds.length) {
    for (const d of await driverProfiles(tx, todayLA(), driverIds)) {
      map.set(`d:${d.id}`, { name: d.fullName, code: d.hovershipCode ?? '', contractor: false });
    }
  }
  if (contractorIds.length) {
    for (const c of await contractorProfiles(tx, { ids: contractorIds })) {
      map.set(`c:${c.id}`, { name: c.name, code: '', contractor: true });
    }
  }
  return map;
}

export interface RunLineView { key: string; driverId: string | null; contractorId: string | null; contractor: boolean; name: string; code: string; routeDays: number; extraJobs: number; packages: number; stops: number; bonusCents: number; payCents: number; marginCents: number | null }

export async function loadRun(tx: Tx, actor: Actor, runId: string, now = new Date()) {
  assertCan(actor, 'payroll.view');
  const showMoney = can(actor.role, 'money.view');
  const { op, live, stored, special } = await resolveRun(tx, runId);
  const operation = op.code;
  const run = stored?.run ?? null;
  const frozen = run && (run.status === 'approved' || run.status === 'paid');

  let lines: RunLineView[];
  let totals: PayrollTotals;
  const view = (l: { driverId: string | null; contractorId: string | null; routeDays: number; extraJobs?: number; packages: number; stops: number; bonusCents: number; payCents: number; marginCents: number }, info: Awaited<ReturnType<typeof payeeInfo>>): RunLineView => {
    const key = payeeKey(l);
    const p = info.get(key);
    return { key, driverId: l.driverId, contractorId: l.contractorId, contractor: !!l.contractorId, name: p?.name ?? '', code: p?.code ?? '', routeDays: l.routeDays, extraJobs: l.extraJobs ?? 0, packages: l.packages, stops: l.stops, bonusCents: l.bonusCents, payCents: l.payCents, marginCents: l.marginCents };
  };
  if (frozen) {
    const refs = await payeeRefs(tx);
    const rows = (await tx.select().from(payrollLines).where(eq(payrollLines.runId, run.id))).map((r) => ({ ...r, ...refs.get(r.payeeId)!, packages: r.pieces }));
    const info = await payeeInfo(tx, rows.map(payeeKey));
    lines = rows.map((r) => view(r, info));
    totals = run.totals as PayrollTotals;
  } else {
    const info = await payeeInfo(tx, live.lines.map(payeeKey));
    lines = live.lines.map((l) => view(l, info));
    totals = live.totals;
  }
  lines.sort((a, b) => a.name.localeCompare(b.name));
  const status: RunStatus = run?.status === 'approved' || run?.status === 'paid' || run?.status === 'reopened' ? run.status : live.ready ? 'ready' : 'draft';
  const reopenableUntil = run?.reopenableUntil?.toISOString() ?? null;
  const approver = run?.approvedBy ? (await tx.select({ name: users.name }).from(users).where(eq(users.id, run.approvedBy)))[0]?.name ?? null : null;
  const info = await payeeInfo(tx, [...live.warnings.newPayees, ...live.warnings.negativeDays.map((d) => d.payee)]);

  return {
    runId, operation, driverSource: op.driverSource, period: live.period, status, showMoney,
    special: special ? {
      reason: special.reason, forOne: !!special.payeeId,
      payeeName: special.payeeId ? (await tx.select({ name: payees.displayName }).from(payees).where(eq(payees.id, special.payeeId)))[0]?.name ?? '' : null,
    } : null,
    canDelete: !!special && can(actor.role, 'payroll.approve') && !run,
    approvedAt: run?.approvedAt?.toISOString() ?? null, approvedBy: approver, paidAt: run?.paidAt?.toISOString() ?? null,
    reopenableUntil,
    canApprove: can(actor.role, 'payroll.approve') && (status === 'ready' || (status === 'reopened' && live.ready)),
    canReopen: can(actor.role, 'payroll.reopen') && status === 'approved' && !!run?.reopenableUntil && run.reopenableUntil > now,
    canMarkPaid: can(actor.role, 'payroll.approve') && status === 'approved',
    canExport: can(actor.role, 'payroll.export'),
    blockers: frozen ? [] : live.blockers,
    weeks: live.weeks.map((w) => ({ start: w, read: live.covered.includes(w) })),
    totals: showMoney ? totals : { ...totals, revenueCents: null, otherRevenueCents: null, profitCents: null },
    lines: lines.map((l) => (showMoney ? l : { ...l, marginCents: null })),
    // Changes since approval don't alter a frozen run; tell the owner if live numbers moved.
    liveDiffersCents: frozen ? live.totals.payCents - totals.payCents : 0,
    warnings: {
      newDrivers: live.warnings.newPayees.map((k) => info.get(k)?.name ?? ''),
      negativeDays: showMoney ? live.warnings.negativeDays.slice(0, 5).map((d) => ({ name: info.get(d.payee)?.name ?? '', date: d.date, marginCents: d.marginCents })) : [],
      negativeDayCount: showMoney ? live.warnings.negativeDays.length : 0,
    },
  };
}

/** Pay periods that have work, for both operations and their own pay cycles (rule 8), newest first. */
export async function listRuns(tx: Tx, actor: Actor, now = new Date()) {
  assertCan(actor, 'payroll.view');
  const runs = [];
  const payCycles: Record<string, string> = {};
  for (const op of await listOperations(tx, { withClosed: true })) {
    const code = op.code;
    payCycles[code] = op.payCycle;
    const dates = await tx.selectDistinct({ date: workView.date }).from(workView).where(eq(workView.operationId, op.id));
    const specials = await tx.select().from(payPeriods).where(and(eq(payPeriods.operationId, op.id), eq(payPeriods.kind, 'special')));
    const ids = [
      ...periodsFor(op.cycleAnchor, op.payCycle, dates.map((d) => d.date)).map((p) => ({ id: `${code}-${p.start}`, p })),
      ...specials.map((x) => ({ id: `${code}-x${x.id}`, p: null })),
    ];
    for (const { id, p } of ids) {
      const r = await loadRun(tx, actor, id, now);
      // A regular period left empty because a special run for everyone took its days isn't listed.
      if (p && !r.lines.length && specials.some((x) => !x.payeeId && x.startDate <= p.end && x.endDate >= p.start)) continue;
      runs.push({ special: r.special, runId: r.runId, operation: r.operation, period: r.period, status: r.status, payCents: r.totals.payCents, bonusCents: r.totals.bonusCents, revenueCents: r.totals.revenueCents, profitCents: r.totals.profitCents, blockers: r.blockers, paidAt: r.paidAt, approvedAt: r.approvedAt });
    }
  }
  runs.sort((a, b) => b.period.end.localeCompare(a.period.end) || a.operation.localeCompare(b.operation));
  return { runs, payCycles, canSpecial: can(actor.role, 'payroll.approve') };
}

/** Rule 3 + §6.8: approve with the exact amount the owner saw; snapshot rates and lock the period. */
export async function approveRun(tx: Tx, actor: Actor, runId: string, expectedPayCents: number, now = new Date()) {
  assertCan(actor, 'payroll.approve');
  const { op, live, stored } = await resolveRun(tx, runId);
  if (stored?.run && (stored.run.status === 'approved' || stored.run.status === 'paid')) throw new RuleError('already_approved');
  if (!live.ready) throw new RuleError('run_not_ready');
  if (live.totals.payCents !== expectedPayCents) throw new RuleError('total_changed');

  const trail: AuditEntry[] = [];
  const log = (table: string, recordId: string, action: AuditEntry['action'], before: unknown, after: unknown) =>
    trail.push({ table, recordId, action, before, after, userId: actor.userId, source: actor.source });

  let periodRow = stored?.period;
  if (!periodRow) {
    [periodRow] = await tx.insert(payPeriods).values({ operationId: op.id, startDate: live.period.start, endDate: live.period.end }).returning();
    log('pay_periods', periodRow!.id, 'insert', null, periodRow);
  }
  const runValues = {
    status: 'approved' as const, totals: live.totals, approvedBy: actor.userId, approvedAt: now,
    reopenableUntil: new Date(now.getTime() + REOPEN_HOURS * 3_600_000), paidAt: null,
  };
  let run;
  if (stored?.run) {
    [run] = await tx.update(payrollRuns).set(runValues).where(eq(payrollRuns.id, stored.run.id)).returning();
    const removed = await tx.delete(payrollLines).where(eq(payrollLines.runId, stored.run.id)).returning();
    for (const l of removed) log('payroll_lines', l.id, 'delete', l, null);
  } else {
    [run] = await tx.insert(payrollRuns).values({ payPeriodId: periodRow!.id, ...runValues }).returning();
  }
  const payeeOf = await payeeIdsByKey(tx);
  const inserted = await tx.insert(payrollLines).values(live.lines.map((l) => ({
    runId: run!.id, payeeId: payeeOf.get(payeeKey(l))!, routeDays: l.routeDays, extraJobs: l.extraJobs, pieces: l.packages, stops: l.stops, bonusCents: l.bonusCents, payCents: l.payCents, marginCents: l.marginCents,
  }))).returning();
  for (const l of inserted) log('payroll_lines', l.id, 'insert', null, l);

  // Snapshot the rate and money on every work record (spec §4: values copied when the period is approved).
  for (const { record: w, values } of live.snapshots()) {
    const [after] = await tx.update(workRecords).set({ ...values, payrollRunId: run!.id, updatedAt: now }).where(eq(workRecords.id, w.id)).returning();
    log('work_records', w.id, 'update', w, after);
  }
  await audit(tx, trail);
  await audit(tx, { table: 'payroll_runs', recordId: run!.id, action: 'approve', before: stored?.run ?? null, after: run, userId: actor.userId, source: actor.source });
  return run!;
}

/** Owner only, within 24 hours of approval; written to the audit log (rule 3). */
export async function reopenRun(tx: Tx, actor: Actor, runId: string, now = new Date()) {
  assertCan(actor, 'payroll.reopen');
  const { stored } = await resolveRun(tx, runId);
  const run = stored?.run;
  if (!run || run.status !== 'approved') throw new RuleError('not_approved');
  if (!run.reopenableUntil || run.reopenableUntil <= now) throw new RuleError('reopen_expired');
  const [after] = await tx.update(payrollRuns).set({ status: 'reopened' }).where(eq(payrollRuns.id, run.id)).returning();
  await audit(tx, { table: 'payroll_runs', recordId: run.id, action: 'reopen', before: run, after, userId: actor.userId, source: actor.source });
  return after!;
}

export async function markRunPaid(tx: Tx, actor: Actor, runId: string, now = new Date()) {
  assertCan(actor, 'payroll.approve');
  const run = (await resolveRun(tx, runId)).stored?.run;
  if (!run || run.status !== 'approved') throw new RuleError('not_approved');
  const [after] = await tx.update(payrollRuns).set({ status: 'paid', paidAt: now }).where(eq(payrollRuns.id, run.id)).returning();
  await audit(tx, { table: 'payroll_runs', recordId: run.id, action: 'update', before: run, after, userId: actor.userId, source: actor.source });
  return after!;
}

export async function exportRun(tx: Tx, actor: Actor, runId: string) {
  assertCan(actor, 'payroll.export');
  const view = await loadRun(tx, { ...actor, role: actor.role }, runId);
  const csv = payrollCsv({ operation: view.operation, start: view.period.start, end: view.period.end },
    view.lines.map((l) => ({ name: l.name, code: l.code, payee: l.contractor ? 'contractor' : 'driver', routeDays: l.routeDays, packages: l.packages, stops: l.stops, bonusCents: l.bonusCents, payCents: l.payCents })));
  const approved = view.status === 'approved' || view.status === 'paid';
  return { csv, fileName: `aarisa-${view.operation}-payroll-${view.period.start}${approved ? '' : '-draft'}.csv` };
}

export type { Blocker };

/**
 * What one person earns in a period of any length (a month, a week, a range), from every client, with the
 * same numbers as payroll: each pay period that touches the range is computed and only the days inside the
 * range count. Says which pay periods are already approved or paid, and the loan repayments taken in them
 * (client request, Dec 8 2026). Money roles only.
 */
export async function personPay(tx: Tx, actor: Actor, driverId: string, from: string, to: string) {
  assertCan(actor, 'money.view');
  const periods = [];
  for (const op of await listOperations(tx, { withClosed: true })) {
    const targets: { p: { start: string; end: string }; runId: string }[] = [];
    for (let p = periodFor(op.cycleAnchor, op.payCycle, from); p.start <= to; p = periodFor(op.cycleAnchor, op.payCycle, addDays(p.end, 1))) targets.push({ p, runId: `${op.code}-${p.start}` });
    // Special runs (any dates, everyone or one person) pay days the regular runs leave out.
    for (const x of await specialPeriods(tx, op.id, from, to)) targets.push({ p: { start: x.startDate, end: x.endDate }, runId: `${op.code}-x${x.id}` });
    for (const { p, runId } of targets) {
      const { live, stored } = await resolveRun(tx, runId);
      const mine = live.items.filter((i) => i.driverId === driverId && i.date >= from && i.date <= to);
      if (mine.length) {
        const st = stored?.run?.status;
        const work = mine.filter((i) => !i.extraJob && !i.correction);
        const extra = mine.filter((i) => i.extraJob);
        periods.push({
          operation: op.code, name: op.name, start: p.start, end: p.end, runId,
          status: st === 'approved' || st === 'paid' || st === 'reopened' ? st : live.ready ? 'ready' : 'draft',
          partial: p.start < from || p.end > to,
          routeDays: work.length,
          units: work.reduce((s, i) => s + i.packages + i.stops, 0),
          workCents: work.reduce((s, i) => s + i.payCents - i.bonusCents, 0),
          bonusCents: work.reduce((s, i) => s + i.bonusCents, 0),
          extraJobs: extra.length,
          extraCents: extra.reduce((s, i) => s + i.payCents, 0),
          correctionsCents: mine.filter((i) => i.correction).reduce((s, i) => s + i.payCents, 0),
          payCents: mine.reduce((s, i) => s + i.payCents, 0),
          missingRateDays: work.filter((i) => i.missingRate).length,
        });
      }
    }
  }
  // Loan and advance repayments taken in pay periods that touch the range.
  const payeeId = await payeeIdOf(tx, { driverId, contractorId: null });
  const repaid = payeeId ? await tx.select({ amount: payAdjustments.amountCents }).from(payAdjustments)
    .innerJoin(payPeriods, eq(payPeriods.id, payAdjustments.payPeriodId))
    .where(and(eq(payAdjustments.payeeId, payeeId), sql`${payAdjustments.loanId} is not null`, lte(payPeriods.startDate, to), gte(payPeriods.endDate, from))) : [];
  const grossCents = periods.reduce((s, x) => s + x.payCents, 0);
  const repaidCents = -repaid.reduce((s, r) => s + Number(r.amount), 0);
  const settled = periods.filter((x) => x.status === 'approved' || x.status === 'paid').reduce((s, x) => s + x.payCents, 0);
  periods.sort((a, b) => a.start.localeCompare(b.start) || a.name.localeCompare(b.name));
  return {
    periods, grossCents, repaidCents, netCents: grossCents - repaidCents,
    approvedCents: settled, pendingCents: grossCents - settled,
    paidCents: periods.filter((x) => x.status === 'paid').reduce((s, x) => s + x.payCents, 0),
    missingRateDays: periods.reduce((s, x) => s + x.missingRateDays, 0),
  };
}

/**
 * A special run (client request, Dec 9 2026): any dates instead of the contract's cycle (two weeks together,
 * one day), for everyone or for one person (a final settlement). Owner only, with a reason; audited. Its days
 * leave the regular runs, so no day is paid twice; it can't touch dates already approved.
 */
export async function createSpecialRun(tx: Tx, actor: Actor, input: { operation: string; from: string; to: string; driverId?: string | null; contractorId?: string | null; reason: string }) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  if (input.to < input.from || addDays(input.from, 92) < input.to) throw new RuleError('invalid_range');
  const payeeId = input.driverId || input.contractorId ? await payeeIdOf(tx, { driverId: input.driverId ?? null, contractorId: input.contractorId ?? null }) : null;
  if ((input.driverId || input.contractorId) && !payeeId) throw new RuleError('not_found');
  // Dates already in an approved (or paid) run can't be paid again.
  const approved = await tx.select({ id: payPeriods.id }).from(payPeriods).innerJoin(payrollRuns, eq(payrollRuns.payPeriodId, payPeriods.id))
    .where(and(eq(payPeriods.operationId, op.id), lte(payPeriods.startDate, input.to), gte(payPeriods.endDate, input.from), inArray(payrollRuns.status, ['approved', 'paid', 'reopened']),
      payeeId ? sql`(${payPeriods.payeeId} is null or ${payPeriods.payeeId} = ${payeeId})` : undefined));
  if (approved.length) throw new RuleError('dates_already_paid');
  const clash = (await specialPeriods(tx, op.id, input.from, input.to)).filter((x) => !payeeId || !x.payeeId || x.payeeId === payeeId);
  if (clash.length) throw new RuleError('special_overlap');
  const [row] = await tx.insert(payPeriods).values({
    operationId: op.id, startDate: input.from, endDate: input.to, kind: 'special', payeeId, reason: input.reason.trim(), createdBy: actor.userId,
  }).returning();
  await audit(tx, { table: 'pay_periods', recordId: row!.id, action: 'insert', after: row, userId: actor.userId, source: actor.source });
  return { runId: `${op.code}-x${row!.id}` };
}

/** A special run that was never approved can be removed; its days go back to the regular runs. */
export async function deleteSpecialRun(tx: Tx, actor: Actor, runId: string) {
  assertCan(actor, 'payroll.approve');
  const { special, stored } = await resolveRun(tx, runId);
  if (!special) throw new RuleError('not_found');
  if (stored?.run) throw new RuleError('already_approved');
  await tx.delete(payPeriods).where(eq(payPeriods.id, special.id));
  await audit(tx, { table: 'pay_periods', recordId: special.id, action: 'delete', before: special, after: null, userId: actor.userId, source: actor.source });
}
