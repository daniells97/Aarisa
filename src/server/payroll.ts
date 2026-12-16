import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { approvedDays, executionView, exceptions, otherRevenues, payAdjustments, payPeriods, payrollLines, payrollRuns, users, workRecords, workView } from '~/db/schema';
import { addDays, todayLA } from '~/domain/dates';
import { can } from '~/domain/permissions';
import { buildRun, payeeKey, payrollCsv, type Blocker, type PayrollTotals, type RunItem } from '~/domain/payroll';
import { rateFor } from '~/domain/rates';
import { periodFor } from '~/domain/periods';
import { assertCan, type Actor } from './actor';
import { audit, type AuditEntry } from './audit';
import { RuleError } from './errors';
import { adjustmentsByExecution, bonusReasonsByExecution } from './adjustments';
import { getOperation, listOperations, type Operation } from './ops';
import { counts, valuationContext } from './valuation';
import { payeeIdOf, payeeIdsByKey, payeeRefs } from './executions';
import { contractorProfiles, driverProfiles } from './people';
import { approvalLookup, approvalRows } from './approvals';

// Payments (client decision, Dec 9 2026; docs/open-questions.md #52). Approving and paying are separate:
// the owner approves days on the review screens, and a payment pays the approved days of the dates the owner
// picks (a week, a day, any range) that aren't paid yet, optionally with approved, unpaid days from before.
// A day is paid by one payment only (approved_days.payroll_run_id), so no record is paid twice.
// A payment is `<operation>-x<pay period id>`; runs approved before this model (`<operation>-<period start>`)
// stay as history, read only.

export const REOPEN_HOURS = 24;
export const MAX_PAYMENT_DAYS = 93;
export type RunStatus = 'draft' | 'ready' | 'approved' | 'reopened' | 'paid';

export function parseRunId(runId: string) {
  let m = /^([a-z0-9_]+)-(\d{4}-\d{2}-\d{2})$/.exec(runId);
  if (m) return { operation: m[1]!, start: m[2]!, periodId: null as string | null };
  m = /^([a-z0-9_]+)-x([0-9a-f-]{36})$/.exec(runId);
  if (m) return { operation: m[1]!, start: '', periodId: m[2]! };
  throw new RuleError('not_found');
}

const paymentId = (op: { code: string }, periodId: string) => `${op.code}-x${periodId}`;

type Period = typeof payPeriods.$inferSelect;
type Run = typeof payrollRuns.$inferSelect;
export const frozenStatus = (run: Run | null) => !!run && (run.status === 'approved' || run.status === 'paid');

/** The pay period and run behind an id. An old run (before payments) exists only once it was approved. */
export async function resolve(tx: Tx, runId: string) {
  const id = parseRunId(runId);
  const op = await getOperation(tx, id.operation);
  const [row] = await tx.select({ period: payPeriods, run: payrollRuns }).from(payPeriods)
    .leftJoin(payrollRuns, eq(payrollRuns.payPeriodId, payPeriods.id))
    .where(id.periodId
      ? and(eq(payPeriods.id, id.periodId), eq(payPeriods.operationId, op.id))
      : and(eq(payPeriods.kind, 'regular'), eq(payPeriods.operationId, op.id), eq(payPeriods.startDate, id.start)));
  if (!row) throw new RuleError('not_found');
  const payment = row.period.kind === 'payment';
  if (!payment && !row.run) throw new RuleError('not_found');
  return { op, period: row.period, run: row.run, payment };
}

/** Values copied onto a work record when its payment is approved (spec §4). */
interface Snapshot {
  record: typeof workView.$inferSelect;
  values: { clientRateCents: number | null; driverRateCents: number | null; driverPayCents: number; revenueCents: number };
}

/**
 * What the work of some days pays, for any contract (rule 8): one item per execution of a payee. Route
 * executions pay pieces × the payee rate valid that day (a special rate first) plus their bonuses; extra
 * executions pay each job at its agreed amount and are not route days. Executions with no payee are not paid.
 */
export async function workItems(tx: Tx, op: Operation, from: string, to: string, opts: { dates?: Set<string>; driverId?: string } = {}) {
  const ctx = await valuationContext(tx, op.id);
  const inDates = (d: string) => !opts.dates || opts.dates.has(d);
  const executions = (await tx.select().from(executionView).where(and(eq(executionView.operationId, op.id), gte(executionView.date, from), lte(executionView.date, to))))
    .filter((e) => e.payeeId && inDates(e.date) && (!opts.driverId || e.payeeDriverId === opts.driverId));
  const records = (await tx.select().from(workView).where(and(eq(workView.operationId, op.id), gte(workView.date, from), lte(workView.date, to)))).filter((w) => inDates(w.date));
  const adjustments = await adjustmentsByExecution(tx, executions.map((e) => e.id));
  const reasons = await bonusReasonsByExecution(tx, executions.map((e) => e.id));
  const workOf = new Map<string, (typeof records)[number][]>();
  for (const w of records) workOf.set(w.executionId, [...(workOf.get(w.executionId) ?? []), w]);

  const items: RunItem[] = [];
  const snapshots: Snapshot[] = [];
  for (const e of executions.sort((a, b) => a.date.localeCompare(b.date))) {
    const payee = { driverId: e.payeeDriverId, contractorId: e.payeeContractorId };
    const work = workOf.get(e.id) ?? [];
    if (e.kind === 'extra') {
      // An extra job pays the amount agreed for it.
      for (const w of work) {
        const pay = w.pieces * (w.driverRateCents ?? 0), revenue = w.pieces * (w.clientRateCents ?? 0);
        items.push({ ...payee, executionId: e.id, routeId: e.routeId, extraJobId: w.extraJobId, date: e.date, packages: 0, stops: 0, bonusCents: 0, extraJob: true, payCents: pay, revenueCents: revenue, missingRate: false });
        snapshots.push({ record: w, values: { clientRateCents: w.clientRateCents, driverRateCents: w.driverRateCents, driverPayCents: pay, revenueCents: revenue } });
      }
      continue;
    }
    const bonus = adjustments.get(e.id) ?? 0;
    if (!work.length && !bonus) continue;
    let pay = 0, revenue = 0, missing = false, revenueUnknown = false;
    const missingRates: { serviceTypeId: string; tierId: string | null }[] = [];
    for (const w of work) {
      const r = rateFor(ctx.rows, w.serviceTypeId, w.tierId, e.payeeId, w.date);
      if (!r.ok) { missing = true; missingRates.push({ serviceTypeId: w.serviceTypeId, tierId: w.tierId }); continue; }
      pay += w.pieces * r.driverCents;
      // What the client's report says it pays for this work (T-Force's Payment) comes first; else pieces × the client rate.
      if (w.reportedAmountCents == null && r.clientCents == null && w.pieces > 0) revenueUnknown = true;
      const earned = w.reportedAmountCents ?? w.pieces * (r.clientCents ?? 0);
      revenue += earned;
      snapshots.push({ record: w, values: { clientRateCents: r.clientCents, driverRateCents: r.driverCents, driverPayCents: w.pieces * r.driverCents, revenueCents: earned } });
    }
    const c = counts(ctx, work.map((w) => ({ serviceTypeId: w.serviceTypeId, tierId: w.tierId, quantity: w.pieces })));
    items.push({ ...payee, executionId: e.id, routeId: e.routeId, date: e.date, packages: c.packages, stops: c.stops, bonusCents: bonus, bonusReason: bonus ? reasons.get(e.id) ?? null : null, payCents: pay + bonus, revenueCents: revenue, missingRate: missing, ...(missing ? { missingRates } : {}), ...(revenueUnknown ? { revenueUnknown } : {}) });
  }
  return { items, snapshots };
}

/** Late corrections of the operation waiting for a payment (an accepted claim on a day already paid). */
async function waitingCorrections(tx: Tx, operationId: string) {
  return tx.select({ adj: payAdjustments }).from(payAdjustments)
    .innerJoin(executionView, eq(executionView.id, payAdjustments.executionId))
    .where(and(eq(executionView.operationId, operationId), eq(payAdjustments.late, true), isNull(payAdjustments.payPeriodId), eq(payAdjustments.status, 'confirmed')))
    .then((rows) => rows.map((r) => r.adj));
}

/** Last approved payment's payees, to spot new drivers or contractors. */
async function previousPayees(tx: Tx, operationId: string, exceptRunId: string | null) {
  const [prev] = await tx.select({ runId: payrollRuns.id }).from(payrollRuns).innerJoin(payPeriods, eq(payrollRuns.payPeriodId, payPeriods.id))
    .where(and(eq(payPeriods.operationId, operationId), inArray(payrollRuns.status, ['approved', 'paid']), exceptRunId ? sql`${payrollRuns.id} <> ${exceptRunId}` : undefined))
    .orderBy(desc(payrollRuns.approvedAt)).limit(1);
  if (!prev) return null;
  const lines = await tx.select({ payeeId: payrollLines.payeeId }).from(payrollLines).where(eq(payrollLines.runId, prev.runId));
  const refs = await payeeRefs(tx);
  return lines.map((l) => payeeKey(refs.get(l.payeeId)!));
}

/**
 * A payment's live numbers. Before approval it pays the approved days in its dates (and, with
 * includesEarlier, before them) not paid by another payment, plus the late corrections waiting and the loan
 * repayments the owner put on it. Once approved, exactly the days it paid.
 */
async function computePayment(tx: Tx, op: Operation, period: Period, run: Run | null, only?: Set<string>) {
  const approved = await approvalRows(tx, op.id, period.includesEarlier ? null : period.startDate, period.endDate);
  const frozen = frozenStatus(run);
  // What it pays: whole days, or some people's days (Dec 16 2026). `only` (date|payee) narrows it to the people the
  // owner picked in Payroll by driver, while it is being approved.
  let units = approved.filter((d) => (frozen ? d.runId === run!.id : !d.runId || d.runId === run?.id));
  if (only && !frozen) units = units.filter((u) => u.payeeId && only.has(`${u.date}|${u.payeeId}`));
  const days = [...new Set(units.map((u) => u.date))].sort();
  const inRange = (d: string) => d >= period.startDate && d <= period.endDate;
  const approvedInRange = new Set(approved.filter((d) => inRange(d.date)).map((d) => d.date));
  const range: string[] = [];
  for (let d = period.startDate; d <= period.endDate; d = addDays(d, 1)) range.push(d);
  // What the owner should know: days of the dates left out, and approved days from before still unpaid.
  const notApproved = range.filter((d) => !approvedInRange.has(d));
  const paidElsewhere = [...new Set(approved.filter((d) => inRange(d.date) && d.runId && d.runId !== run?.id).map((d) => d.date))];
  const earlierRows = period.includesEarlier || frozen ? [] : [...new Set((await approvalRows(tx, op.id, null, addDays(period.startDate, -1))).filter((d) => !d.runId).map((d) => d.date))];

  const dates = new Set(days);
  const found = days.length ? await workItems(tx, op, days[0]!, days.at(-1)!, { dates }) : { items: [], snapshots: [] };
  // Only the work of the people (or whole days) it pays.
  const covers = approvalLookup(units);
  const payeeOfKey = await payeeIdsByKey(tx);
  const items = found.items.filter((i) => !!covers(i.date, payeeOfKey.get(payeeKey(i))));
  const kept = new Set(items.map((i) => i.executionId));
  const snapshots = found.snapshots.filter((x) => kept.has(x.record.executionId));
  const wholeDays = [...new Set(units.filter((u) => !u.payeeId).map((u) => u.date))];

  // Late corrections and loan repayments: those on this payment, and while it's open the corrections waiting.
  const refs = await payeeRefs(tx);
  const own = await tx.select().from(payAdjustments).where(and(eq(payAdjustments.payPeriodId, period.id), eq(payAdjustments.status, 'confirmed')));
  const waiting = frozen ? [] : await waitingCorrections(tx, op.id);
  for (const a of [...own, ...waiting]) {
    const payee = refs.get(a.payeeId);
    if (!payee) continue;
    items.push({ ...payee, date: period.startDate, packages: 0, stops: 0, bonusCents: 0, payCents: Number(a.amountCents), revenueCents: 0, missingRate: false, correction: true });
  }

  // Other revenue (STEM) of the whole days paid: profit only.
  const [other] = wholeDays.length ? await tx.select({ total: sql<string>`coalesce(sum(${otherRevenues.amountCents}), 0)` }).from(otherRevenues)
    .where(and(eq(otherRevenues.operationId, op.id), inArray(otherRevenues.date, wholeDays))) : [];
  // An approved day had no open difference; one opened since (a report loaded again) holds the payment.
  const [open] = op.blocksPayrollOnExceptions && days.length ? await tx.select({ n: sql<number>`count(*)::int` }).from(exceptions)
    .where(and(eq(exceptions.operationId, op.id), eq(exceptions.status, 'open'), inArray(exceptions.date, days))) : [];
  const result = buildRun({
    items, otherRevenueCents: Number(other?.total ?? 0), expectedWeeks: [], coveredWeeks: [],
    openExceptions: open?.n ?? 0, previousPayees: await previousPayees(tx, op.id, run?.id ?? null),
  });
  const snapshotsFn = (): Snapshot[] => {
    if (items.some((i) => i.missingRate)) throw new RuleError('run_not_ready');
    return snapshots;
  };
  return {
    days, units, items, snapshots: snapshotsFn, waiting, ...result,
    notApproved, paidElsewhere,
    earlier: earlierRows.length ? { count: earlierRows.length, first: earlierRows[0]!, last: earlierRows.at(-1)! } : null,
  };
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

export interface RunLineView {
  key: string; driverId: string | null; contractorId: string | null; contractor: boolean; name: string; code: string; routeDays: number; extraJobs: number; packages: number; stops: number; bonusCents: number; payCents: number; marginCents: number | null;
  /** Loan repayments taken in this payment (negative) and corrections paid in it; earned = pay − those. */
  loansCents: number; correctionsCents: number;
  /** Paid driver by driver (Dec 16 2026). */
  paid: { at: string; method: string | null; reference: string | null; by: string | null } | null;
}

const EMPTY_WARNINGS = { newPayees: [] as string[], negativeDays: [] as { payee: string; date: string; marginCents: number }[] };

export async function loadRun(tx: Tx, actor: Actor, runId: string, now = new Date()) {
  assertCan(actor, 'payroll.view');
  const showMoney = can(actor.role, 'money.view');
  const { op, period, run, payment } = await resolve(tx, runId);
  const frozen = frozenStatus(run);
  // Runs from before payments are history: only what was stored at approval.
  const live = payment ? await computePayment(tx, op, period, run) : null;
  const refsAll = await payeeRefs(tx);
  const keyOfPayee = (id: string) => { const r = refsAll.get(id); return r ? payeeKey(r) : ''; };
  // Per person: loan repayments and late corrections on this payment, and whether (and how) they were paid.
  const adjs = await tx.select({ payeeId: payAdjustments.payeeId, amount: payAdjustments.amountCents, loanId: payAdjustments.loanId, late: payAdjustments.late })
    .from(payAdjustments).where(and(eq(payAdjustments.payPeriodId, period.id), eq(payAdjustments.status, 'confirmed')));
  const loansOf = new Map<string, number>(), correctionsOf = new Map<string, number>();
  for (const a of adjs) {
    const m = a.loanId ? loansOf : correctionsOf;
    m.set(keyOfPayee(a.payeeId), (m.get(keyOfPayee(a.payeeId)) ?? 0) + Number(a.amount));
  }
  const storedLines = run ? await tx.select().from(payrollLines).where(eq(payrollLines.runId, run.id)) : [];
  const paidOf = new Map(storedLines.map((l) => [keyOfPayee(l.payeeId), l]));
  const payers = [...new Set(storedLines.map((l) => l.paidBy).filter((x): x is string => !!x))];
  const userName = new Map(payers.length ? (await tx.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, payers))).map((u) => [u.id, u.name]) : []);

  const view = (l: { driverId: string | null; contractorId: string | null; routeDays: number; extraJobs?: number; packages: number; stops: number; bonusCents: number; payCents: number; marginCents: number }, info: Awaited<ReturnType<typeof payeeInfo>>): RunLineView => {
    const key = payeeKey(l);
    const p = info.get(key);
    const paid = paidOf.get(key);
    return {
      key, driverId: l.driverId, contractorId: l.contractorId, contractor: !!l.contractorId, name: p?.name ?? '', code: p?.code ?? '', routeDays: l.routeDays, extraJobs: l.extraJobs ?? 0, packages: l.packages, stops: l.stops, bonusCents: l.bonusCents, payCents: l.payCents, marginCents: l.marginCents,
      loansCents: loansOf.get(key) ?? 0, correctionsCents: correctionsOf.get(key) ?? 0,
      paid: paid?.paidAt ? { at: paid.paidAt.toISOString(), method: paid.paidMethod, reference: paid.paidReference, by: paid.paidBy ? userName.get(paid.paidBy) ?? null : null } : null,
    };
  };
  let lines: RunLineView[];
  let totals: PayrollTotals;
  if (frozen || !live) {
    const refs = await payeeRefs(tx);
    const rows = (await tx.select().from(payrollLines).where(eq(payrollLines.runId, run!.id))).map((r) => ({ ...r, ...refs.get(r.payeeId)!, packages: r.pieces }));
    const info = await payeeInfo(tx, rows.map(payeeKey));
    lines = rows.map((r) => view(r, info));
    totals = run!.totals as PayrollTotals;
  } else {
    const info = await payeeInfo(tx, live.lines.map(payeeKey));
    lines = live.lines.map((l) => view(l, info));
    totals = live.totals;
  }
  lines.sort((a, b) => a.name.localeCompare(b.name));
  const revenueUnknown = !frozen && !!live?.items.some((i) => i.revenueUnknown);
  const status: RunStatus = run?.status === 'approved' || run?.status === 'paid' || run?.status === 'reopened' ? run.status : live?.ready ? 'ready' : 'draft';
  const approver = run?.approvedBy ? (await tx.select({ name: users.name }).from(users).where(eq(users.id, run.approvedBy)))[0]?.name ?? null : null;
  const warnings = live && !frozen ? live.warnings : EMPTY_WARNINGS;
  const info = await payeeInfo(tx, [...warnings.newPayees, ...warnings.negativeDays.map((d) => d.payee)]);
  const owner = can(actor.role, 'payroll.approve');
  const open = payment && !frozen;
  const days = live?.days ?? [];

  return {
    runId, operation: op.code, driverSource: op.driverSource, status, showMoney,
    period: { start: period.startDate, end: period.endDate },
    /** Dates actually paid: the approved days (some may be earlier than the dates picked). */
    paidDays: { count: days.length, first: days[0] ?? null, last: days.at(-1) ?? null },
    payment: payment ? {
      includesEarlier: period.includesEarlier,
      notApproved: live!.notApproved, paidElsewhere: live!.paidElsewhere, earlier: live!.earlier,
      corrections: live!.waiting.length,
    } : null,
    legacy: !payment,
    canDelete: owner && open,
    canEdit: owner && open,
    approvedAt: run?.approvedAt?.toISOString() ?? null, approvedBy: approver, paidAt: run?.paidAt?.toISOString() ?? null,
    reopenableUntil: run?.reopenableUntil?.toISOString() ?? null,
    canApprove: owner && payment && (status === 'ready' || (status === 'reopened' && !!live?.ready)),
    // Decided Dec 9 2026 (client): an approved payment can be reopened while it isn't marked paid (no 24-hour limit).
    canReopen: can(actor.role, 'payroll.reopen') && payment && status === 'approved' && !storedLines.some((l) => l.paidAt && l.paidMethod !== 'nothing'),
    canMarkPaid: owner && status === 'approved',
    canEditPaid: owner && status === 'approved',
    paidCount: lines.filter((l) => l.paid).length,
    canExport: can(actor.role, 'payroll.export'),
    blockers: frozen || !live ? [] : live.blockers,
    // Revenue and profit only when known: no made-up $0 revenue while what the client pays isn't (Dec 14 2026).
    totals: showMoney && !revenueUnknown ? totals : { ...totals, revenueCents: null, otherRevenueCents: null, profitCents: null },
    lines: lines.map((l) => (showMoney && !revenueUnknown ? l : { ...l, marginCents: null })),
    revenueUnknown,
    // Changes since approval don't alter a frozen payment; tell the owner if live numbers moved.
    liveDiffersCents: frozen && live ? live.totals.payCents - totals.payCents : 0,
    warnings: {
      newDrivers: warnings.newPayees.map((k) => info.get(k)?.name ?? ''),
      negativeDays: showMoney ? warnings.negativeDays.slice(0, 5).map((d) => ({ name: info.get(d.payee)?.name ?? '', date: d.date, marginCents: d.marginCents })) : [],
      negativeDayCount: showMoney ? warnings.negativeDays.length : 0,
    },
  };
}

/** Approved days not paid yet, per operation (what a new payment would pay). */
async function unpaidDays(tx: Tx, operationId: string) {
  const rows = [...new Set((await tx.select({ date: approvedDays.date }).from(approvedDays)
    .where(and(eq(approvedDays.operationId, operationId), isNull(approvedDays.payrollRunId))).orderBy(approvedDays.date)).map((r) => r.date))];
  return rows.length ? { count: rows.length, first: rows[0]!, last: rows.at(-1)! } : null;
}

/**
 * Payments of both operations, newest first, with the runs approved before payments existed, and for each
 * operation what is approved and not paid yet and the dates its own pay cycle suggests (rule 8).
 */
export async function listRuns(tx: Tx, actor: Actor, now = new Date()) {
  assertCan(actor, 'payroll.view');
  const runs = [];
  const operations = [];
  const today = todayLA(now);
  for (const op of await listOperations(tx, { withClosed: true })) {
    const rows = await tx.select({ period: payPeriods, run: payrollRuns }).from(payPeriods).leftJoin(payrollRuns, eq(payrollRuns.payPeriodId, payPeriods.id))
      .where(eq(payPeriods.operationId, op.id));
    let openRunId: string | null = null;
    for (const { period, run } of rows) {
      const payment = period.kind === 'payment';
      if (!payment && !run) continue; // a holder from before payments, never approved
      const id = payment ? paymentId(op, period.id) : `${op.code}-${period.startDate}`;
      const r = await loadRun(tx, actor, id, now);
      if (payment && (r.status === 'draft' || r.status === 'ready' || r.status === 'reopened')) openRunId = id;
      runs.push({ runId: r.runId, operation: r.operation, period: r.period, paidDays: r.paidDays, legacy: r.legacy, status: r.status, payCents: r.totals.payCents, bonusCents: r.totals.bonusCents, revenueCents: r.totals.revenueCents, profitCents: r.totals.profitCents, blockers: r.blockers, paidAt: r.paidAt, approvedAt: r.approvedAt, approvedBy: r.approvedBy });
    }
    // The last full pay period of the contract's cycle: the usual dates to pay.
    const current = periodFor(op.cycleAnchor, op.payCycle, today);
    const last = periodFor(op.cycleAnchor, op.payCycle, addDays(current.start, -1));
    if (op.active || rows.length) operations.push({ code: op.code, name: op.name, payCycle: op.payCycle, suggested: { from: last.start, to: last.end }, unpaid: await unpaidDays(tx, op.id), openRunId });
  }
  runs.sort((a, b) => b.period.end.localeCompare(a.period.end) || a.operation.localeCompare(b.operation));
  return { runs, operations, canCreate: can(actor.role, 'payroll.approve') };
}

/**
 * A new payment (owner): the dates to pay, a week, a day or any range, and whether approved days from before
 * that aren't paid yet go in too. One open payment per operation at a time, so two can't take the same day.
 */
export async function createPayment(tx: Tx, actor: Actor, input: { operation: string; from: string; to: string; includesEarlier: boolean }) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  if (input.to < input.from || addDays(input.from, MAX_PAYMENT_DAYS - 1) < input.to) throw new RuleError('invalid_range');
  const open = await tx.select({ id: payPeriods.id, status: payrollRuns.status }).from(payPeriods).leftJoin(payrollRuns, eq(payrollRuns.payPeriodId, payPeriods.id))
    .where(and(eq(payPeriods.operationId, op.id), eq(payPeriods.kind, 'payment')));
  const pending = open.find((p) => !p.status || p.status === 'reopened');
  if (pending) throw new RuleError('payment_open');
  const [row] = await tx.insert(payPeriods).values({
    operationId: op.id, startDate: input.from, endDate: input.to, kind: 'payment', includesEarlier: input.includesEarlier, createdBy: actor.userId,
  }).returning();
  await audit(tx, { table: 'pay_periods', recordId: row!.id, action: 'insert', after: row, userId: actor.userId, source: actor.source });
  return { runId: paymentId(op, row!.id) };
}

/** Includes (or leaves out) the approved, unpaid days before the payment's dates, while it's open. */
export async function setIncludesEarlier(tx: Tx, actor: Actor, runId: string, includesEarlier: boolean) {
  assertCan(actor, 'payroll.approve');
  const { period, run, payment } = await resolve(tx, runId);
  if (!payment || frozenStatus(run)) throw new RuleError('already_approved');
  const [after] = await tx.update(payPeriods).set({ includesEarlier }).where(eq(payPeriods.id, period.id)).returning();
  await audit(tx, { table: 'pay_periods', recordId: period.id, action: 'update', before: period, after, userId: actor.userId, source: actor.source });
}

/**
 * Rule 3 + §6.8: approve with the exact amount the owner saw. Snapshots rates on the work records, marks
 * each day paid by this payment (a day already paid can't be taken) and takes the late corrections waiting.
 */
export async function approveRun(tx: Tx, actor: Actor, runId: string, expectedPayCents: number, now = new Date(), only?: Set<string>) {
  assertCan(actor, 'payroll.approve');
  const { op, period, run: stored, payment } = await resolve(tx, runId);
  if (!payment || frozenStatus(stored)) throw new RuleError('already_approved');
  const live = await computePayment(tx, op, period, stored, only);
  if (!live.ready) throw new RuleError('run_not_ready');
  if (live.totals.payCents !== expectedPayCents) throw new RuleError('total_changed');

  const trail: AuditEntry[] = [];
  const log = (table: string, recordId: string, action: AuditEntry['action'], before: unknown, after: unknown) =>
    trail.push({ table, recordId, action, before, after, userId: actor.userId, source: actor.source });

  const runValues = {
    status: 'approved' as const, totals: live.totals, approvedBy: actor.userId, approvedAt: now,
    reopenableUntil: new Date(now.getTime() + REOPEN_HOURS * 3_600_000), paidAt: null,
  };
  let run;
  if (stored) {
    [run] = await tx.update(payrollRuns).set(runValues).where(eq(payrollRuns.id, stored.id)).returning();
    const removed = await tx.delete(payrollLines).where(eq(payrollLines.runId, stored.id)).returning();
    for (const l of removed) log('payroll_lines', l.id, 'delete', l, null);
  } else {
    [run] = await tx.insert(payrollRuns).values({ payPeriodId: period.id, ...runValues }).returning();
  }
  const payeeOf = await payeeIdsByKey(tx);
  if (live.lines.length) {
    const inserted = await tx.insert(payrollLines).values(live.lines.map((l) => ({
      runId: run!.id, payeeId: payeeOf.get(payeeKey(l))!, routeDays: l.routeDays, extraJobs: l.extraJobs, pieces: l.packages, stops: l.stops, bonusCents: l.bonusCents, payCents: l.payCents, marginCents: l.marginCents,
    }))).returning();
    for (const l of inserted) log('payroll_lines', l.id, 'insert', null, l);
    // Nothing to transfer (all of it went to loans): that person is paid already (Dec 16 2026).
    const nothing = inserted.filter((l) => Number(l.payCents) <= 0);
    if (nothing.length) {
      const done = await tx.update(payrollLines).set({ paidAt: now, paidMethod: 'nothing', paidBy: actor.userId }).where(inArray(payrollLines.id, nothing.map((l) => l.id))).returning();
      for (const l of done) log('payroll_lines', l.id, 'update', nothing.find((x) => x.id === l.id), l);
    }
  }

  // The days: each one is paid by this payment only.
  if (live.units.length) {
    const ids = live.units.map((u) => u.id);
    const before = await tx.select().from(approvedDays).where(inArray(approvedDays.id, ids));
    if (before.some((d) => d.payrollRunId && d.payrollRunId !== run!.id) || before.length !== ids.length) throw new RuleError('dates_already_paid');
    const after = await tx.update(approvedDays).set({ payrollRunId: run!.id }).where(inArray(approvedDays.id, ids)).returning();
    for (const a of after) log('approved_days', a.id, 'update', before.find((b) => b.id === a.id), a);
  }
  // Late corrections waiting are paid here.
  for (const a of live.waiting) {
    const [after] = await tx.update(payAdjustments).set({ payPeriodId: period.id, updatedAt: now }).where(and(eq(payAdjustments.id, a.id), isNull(payAdjustments.payPeriodId))).returning();
    if (!after) throw new RuleError('total_changed');
    log('pay_adjustments', a.id, 'update', a, after);
  }
  // Snapshot the rate and money on every work record (spec §4: values copied when the payment is approved).
  const snaps = live.snapshots();
  const kept = new Set(snaps.map((s) => s.record.id));
  if (stored) {
    // Approved again after a reopen: records of days no longer in it aren't paid by it.
    const dropped = await tx.select().from(workRecords).where(eq(workRecords.payrollRunId, stored.id));
    for (const w of dropped.filter((x) => !kept.has(x.id))) {
      const [after] = await tx.update(workRecords).set({ payrollRunId: null, clientRateCents: null, driverRateCents: null, driverPayCents: null, revenueCents: null, updatedAt: now }).where(eq(workRecords.id, w.id)).returning();
      log('work_records', w.id, 'update', w, after);
    }
  }
  for (const { record: w, values } of snaps) {
    const [after] = await tx.update(workRecords).set({ ...values, payrollRunId: run!.id, updatedAt: now }).where(eq(workRecords.id, w.id)).returning();
    log('work_records', w.id, 'update', w, after);
  }
  await audit(tx, trail);
  await audit(tx, { table: 'payroll_runs', recordId: run!.id, action: 'approve', before: stored ?? null, after: run, userId: actor.userId, source: actor.source });
  return run!;
}

/** What a payment being prepared pays now, optionally only the people's days picked (date|payee). */
export async function livePayCents(tx: Tx, runId: string, only?: Set<string>) {
  const { op, period, run } = await resolve(tx, runId);
  return (await computePayment(tx, op, period, run, only)).totals.payCents;
}

/**
 * Owner only, while it isn't marked paid (decided Dec 9 2026; it was 24 hours); written to the audit log (rule 3). Its days are unpaid again, so
 * the owner can take their approval back, fix them and approve the payment again (or delete it).
 */
export async function reopenRun(tx: Tx, actor: Actor, runId: string, now = new Date()) {
  assertCan(actor, 'payroll.reopen');
  const { run, payment } = await resolve(tx, runId);
  if (!run || run.status !== 'approved' || !payment) throw new RuleError('not_approved');
  // Someone already got their money: their amount can't change any more (Dec 16 2026).
  const paidLines = await tx.select({ id: payrollLines.id }).from(payrollLines)
    .where(and(eq(payrollLines.runId, run.id), isNotNull(payrollLines.paidAt), ne(payrollLines.paidMethod, 'nothing')));
  if (paidLines.length) throw new RuleError('some_paid');
  const [after] = await tx.update(payrollRuns).set({ status: 'reopened' }).where(eq(payrollRuns.id, run.id)).returning();
  const released = await tx.update(approvedDays).set({ payrollRunId: null }).where(eq(approvedDays.payrollRunId, run.id)).returning();
  await audit(tx, [
    ...released.map((d) => ({ table: 'approved_days', recordId: d.id, action: 'update' as const, before: { ...d, payrollRunId: run.id }, after: d, userId: actor.userId, source: actor.source })),
    { table: 'payroll_runs', recordId: run.id, action: 'reopen', before: run, after, userId: actor.userId, source: actor.source },
  ]);
  return after!;
}

/**
 * Deletes a payment that isn't approved (never, or reopened): its days stay approved and unpaid, its late
 * corrections wait for the next payment and the loan repayments put on it are removed. Owner only, audited.
 */
export async function deletePayment(tx: Tx, actor: Actor, runId: string, now = new Date()) {
  assertCan(actor, 'payroll.approve');
  const { period, run, payment } = await resolve(tx, runId);
  if (!payment || frozenStatus(run)) throw new RuleError('already_approved');
  const trail: AuditEntry[] = [];
  const log = (table: string, recordId: string, action: AuditEntry['action'], before: unknown, after: unknown) =>
    trail.push({ table, recordId, action, before, after, userId: actor.userId, source: actor.source });
  const adjs = await tx.select().from(payAdjustments).where(eq(payAdjustments.payPeriodId, period.id));
  for (const a of adjs) {
    if (a.late) {
      const [after] = await tx.update(payAdjustments).set({ payPeriodId: null, updatedAt: now }).where(eq(payAdjustments.id, a.id)).returning();
      log('pay_adjustments', a.id, 'update', a, after);
    } else {
      await tx.delete(payAdjustments).where(eq(payAdjustments.id, a.id));
      log('pay_adjustments', a.id, 'delete', a, null);
    }
  }
  if (run) {
    const records = await tx.select().from(workRecords).where(eq(workRecords.payrollRunId, run.id));
    for (const w of records) {
      const [after] = await tx.update(workRecords).set({ payrollRunId: null, clientRateCents: null, driverRateCents: null, driverPayCents: null, revenueCents: null, updatedAt: now }).where(eq(workRecords.id, w.id)).returning();
      log('work_records', w.id, 'update', w, after);
    }
    const lines = await tx.delete(payrollLines).where(eq(payrollLines.runId, run.id)).returning();
    for (const l of lines) log('payroll_lines', l.id, 'delete', l, null);
    await tx.delete(payrollRuns).where(eq(payrollRuns.id, run.id));
    log('payroll_runs', run.id, 'delete', run, null);
  }
  await tx.delete(payPeriods).where(eq(payPeriods.id, period.id));
  log('pay_periods', period.id, 'delete', period, null);
  await audit(tx, trail);
}

export const PAY_METHODS = ['zelle', 'transfer', 'cash', 'check', 'other'] as const;
export type PayMethod = (typeof PAY_METHODS)[number];

/** Closes the payment once every person on it is paid. */
async function closeIfAllPaid(tx: Tx, actor: Actor, run: Run, now: Date) {
  const lines = await tx.select({ paidAt: payrollLines.paidAt }).from(payrollLines).where(eq(payrollLines.runId, run.id));
  if (lines.some((l) => !l.paidAt)) return run;
  const [after] = await tx.update(payrollRuns).set({ status: 'paid', paidAt: now }).where(eq(payrollRuns.id, run.id)).returning();
  await audit(tx, { table: 'payroll_runs', recordId: run.id, action: 'update', before: run, after, userId: actor.userId, source: actor.source });
  return after!;
}

/** "Mark all as paid": everyone not paid yet is paid now, the same way; the payment is closed. */
export async function markRunPaid(tx: Tx, actor: Actor, runId: string, now = new Date(), how: { method?: PayMethod | null; reference?: string | null } = {}) {
  assertCan(actor, 'payroll.approve');
  const { run } = await resolve(tx, runId);
  if (!run || run.status !== 'approved') throw new RuleError('not_approved');
  const open = await tx.select().from(payrollLines).where(and(eq(payrollLines.runId, run.id), isNull(payrollLines.paidAt)));
  if (open.length) {
    const done = await tx.update(payrollLines).set({ paidAt: now, paidMethod: how.method ?? null, paidReference: how.reference?.trim() || null, paidBy: actor.userId })
      .where(inArray(payrollLines.id, open.map((l) => l.id))).returning();
    await audit(tx, done.map((l) => ({ table: 'payroll_lines', recordId: l.id, action: 'update' as const, before: open.find((x) => x.id === l.id), after: l, userId: actor.userId, source: actor.source })));
  }
  return closeIfAllPaid(tx, actor, run, now);
}

/** One person of an approved payment is paid (Dec 16 2026), with how; the payment closes when it's the last one. */
export async function markLinePaid(tx: Tx, actor: Actor, input: { runId: string; driverId?: string | null; contractorId?: string | null; method: PayMethod; reference?: string | null }, now = new Date()) {
  assertCan(actor, 'payroll.approve');
  const { run } = await resolve(tx, input.runId);
  if (!run || run.status !== 'approved') throw new RuleError('not_approved');
  const payeeId = await payeeIdOf(tx, { driverId: input.driverId ?? null, contractorId: input.contractorId ?? null });
  const [line] = await tx.select().from(payrollLines).where(and(eq(payrollLines.runId, run.id), eq(payrollLines.payeeId, payeeId ?? '00000000-0000-0000-0000-000000000000')));
  if (!line) throw new RuleError('not_found');
  if (line.paidAt) throw new RuleError('already_paid');
  const [after] = await tx.update(payrollLines).set({ paidAt: now, paidMethod: input.method, paidReference: input.reference?.trim() || null, paidBy: actor.userId }).where(eq(payrollLines.id, line.id)).returning();
  await audit(tx, { table: 'payroll_lines', recordId: line.id, action: 'update', before: line, after, userId: actor.userId, source: actor.source });
  const r = await closeIfAllPaid(tx, actor, run, now);
  return { status: r.status };
}

/** Takes back "paid" on one person, while the payment isn't closed (a mistake). */
export async function unmarkLinePaid(tx: Tx, actor: Actor, input: { runId: string; driverId?: string | null; contractorId?: string | null }) {
  assertCan(actor, 'payroll.approve');
  const { run } = await resolve(tx, input.runId);
  if (!run || run.status !== 'approved') throw new RuleError('period_locked');
  const payeeId = await payeeIdOf(tx, { driverId: input.driverId ?? null, contractorId: input.contractorId ?? null });
  const [line] = await tx.select().from(payrollLines).where(and(eq(payrollLines.runId, run.id), eq(payrollLines.payeeId, payeeId ?? '00000000-0000-0000-0000-000000000000')));
  if (!line?.paidAt || line.paidMethod === 'nothing') throw new RuleError('not_found');
  const [after] = await tx.update(payrollLines).set({ paidAt: null, paidMethod: null, paidReference: null, paidBy: null }).where(eq(payrollLines.id, line.id)).returning();
  await audit(tx, { table: 'payroll_lines', recordId: line.id, action: 'update', before: line, after, userId: actor.userId, source: actor.source });
}

export async function exportRun(tx: Tx, actor: Actor, runId: string) {
  assertCan(actor, 'payroll.export');
  const view = await loadRun(tx, actor, runId);
  const start = view.paidDays.first && view.paidDays.first < view.period.start ? view.paidDays.first : view.period.start;
  const csv = payrollCsv({ operation: view.operation, start, end: view.period.end },
    view.lines.map((l) => ({ name: l.name, code: l.code, payee: l.contractor ? 'contractor' : 'driver', routeDays: l.routeDays, packages: l.packages, stops: l.stops, bonusCents: l.bonusCents, payCents: l.payCents })));
  const approved = view.status === 'approved' || view.status === 'paid';
  return { csv, fileName: `aarisa-${view.operation}-payroll-${view.period.start}${approved ? '' : '-draft'}.csv` };
}

export type { Blocker };

/**
 * Pay, revenue and what is already paid for the work of some dates (the overview's week or month), live:
 * the rate valid each day, bonuses and extra jobs. `paidCents` is the part on days of payments marked paid.
 */
export async function rangePay(tx: Tx, operationCode: string, from: string, to: string) {
  const op = await getOperation(tx, operationCode);
  const { items } = await workItems(tx, op, from, to);
  const days = await tx.select({ id: approvedDays.id, date: approvedDays.date, payeeId: approvedDays.payeeId, runId: approvedDays.payrollRunId }).from(approvedDays)
    .innerJoin(payrollRuns, eq(payrollRuns.id, approvedDays.payrollRunId))
    .where(and(eq(approvedDays.operationId, op.id), gte(approvedDays.date, from), lte(approvedDays.date, to), eq(payrollRuns.status, 'paid')));
  const paidOf = approvalLookup(days);
  const payeeOfKey = await payeeIdsByKey(tx);
  const isPaid = (i: RunItem) => !!paidOf(i.date, payeeOfKey.get(payeeKey(i)));
  const sum = (xs: RunItem[], k: 'payCents' | 'revenueCents' | 'bonusCents') => xs.reduce((s, i) => s + i[k], 0);
  return {
    payCents: sum(items, 'payCents'), revenueCents: sum(items, 'revenueCents'), bonusCents: sum(items, 'bonusCents'),
    paidCents: sum(items.filter(isPaid), 'payCents'),
    missingRates: items.filter((i) => i.missingRate).length,
    /** Route-days whose revenue isn't known (no reported amount and no client rate). */
    revenueUnknown: items.filter((i) => i.revenueUnknown).length,
  };
}

/**
 * What one person earns in a period of any length (a month, a week, a range), from every client, with the
 * same numbers as payroll. Grouped by the payment that paid each day; days not paid yet are grouped as
 * approved (to pay) or not approved yet. Loan repayments taken in payments that touch the range are listed
 * (client request, Dec 8 2026). Money roles only.
 */
export async function personPay(tx: Tx, actor: Actor, driverId: string, from: string, to: string) {
  assertCan(actor, 'money.view');
  const periods = [];
  const payeeId = await payeeIdOf(tx, { driverId, contractorId: null });
  for (const op of await listOperations(tx, { withClosed: true })) {
    const { items } = await workItems(tx, op, from, to, { driverId });
    if (!items.length) continue;
    const approved = await tx.select({ id: approvedDays.id, date: approvedDays.date, payeeId: approvedDays.payeeId, runId: approvedDays.payrollRunId, status: payrollRuns.status, period: payPeriods })
      .from(approvedDays).leftJoin(payrollRuns, eq(payrollRuns.id, approvedDays.payrollRunId)).leftJoin(payPeriods, eq(payPeriods.id, payrollRuns.payPeriodId))
      .where(and(eq(approvedDays.operationId, op.id), gte(approvedDays.date, from), lte(approvedDays.date, to), or(isNull(approvedDays.payeeId), eq(approvedDays.payeeId, payeeId ?? '00000000-0000-0000-0000-000000000000'))));
    // Their own approval of a day (only some people approved) comes before the whole day's.
    const byDate = new Map([...approved].sort((x, y) => Number(!!x.payeeId) - Number(!!y.payeeId)).map((a) => [a.date, a]));
    const groups = new Map<string, { runId: string | null; status: string; start: string; end: string; items: RunItem[] }>();
    for (const i of items) {
      const a = byDate.get(i.date);
      const key = a?.period ? `run:${a.period.id}` : a ? 'approved' : 'pending';
      const g = groups.get(key) ?? {
        runId: a?.period ? (a.period.kind === 'payment' ? paymentId(op, a.period.id) : `${op.code}-${a.period.startDate}`) : null,
        status: a?.period ? a.status! : a ? 'to_pay' : 'not_approved',
        start: a?.period?.startDate ?? i.date, end: a?.period?.endDate ?? i.date, items: [],
      };
      if (!a?.period) { g.start = g.start < i.date ? g.start : i.date; g.end = g.end > i.date ? g.end : i.date; }
      g.items.push(i);
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      const work = g.items.filter((i) => !i.extraJob);
      const extra = g.items.filter((i) => i.extraJob);
      periods.push({
        operation: op.code, name: op.name, start: g.start, end: g.end, runId: g.runId, status: g.status,
        partial: !!g.runId && (g.start < from || g.end > to),
        routeDays: work.length,
        units: work.reduce((s, i) => s + i.packages + i.stops, 0),
        workCents: work.reduce((s, i) => s + i.payCents - i.bonusCents, 0),
        bonusCents: work.reduce((s, i) => s + i.bonusCents, 0),
        extraJobs: extra.length,
        extraCents: extra.reduce((s, i) => s + i.payCents, 0),
        correctionsCents: 0,
        payCents: g.items.reduce((s, i) => s + i.payCents, 0),
        missingRateDays: work.filter((i) => i.missingRate).length,
      });
    }
  }
  // Loan and advance repayments taken in payments that touch the range.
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
