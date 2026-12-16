import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { approvedDays, executionView, payAdjustments, payPeriods, payrollRuns } from '~/db/schema';
import { addDays } from '~/domain/dates';
import { assertCan, type Actor } from './actor';
import { setManualBonus } from './adjustments';
import { approveDays, approvePersonDays } from './approvals';
import { audit } from './audit';
import { deductLoan } from './driver-ledger';
import { RuleError } from './errors';
import { assertNotLocked, getOperation } from './ops';
import { approveRun, createPayment, livePayCents, reopenRun } from './payroll';
import { loadPayrollDetail, openPayment } from './payroll-detail';

/** Longest payment, as in Payments. */
const MAX_DAYS = 62;

/**
 * "Approve payment" in Payroll by driver (client request, Dec 9 2026): approves the days of the dates and the
 * payment of what isn't paid yet in one step, with the loan repayments the owner chose. Refused while a
 * difference is open, the report is missing or a rate is missing; refused if the money changed since it was
 * shown. A payment being prepared for this client is used, set to these dates.
 */
export async function approvePayDates(tx: Tx, actor: Actor, input: {
  operation: string; from: string; to: string; expectedCents: number; deductions: { loanId: string; amountCents: number }[];
  /** Optional (Dec 16 2026): only these people's days are approved and paid; the rest stays for later. */
  items?: { date: string; payeeId: string }[];
}) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  if (input.to < input.from || addDays(input.from, MAX_DAYS - 1) < input.to) throw new RuleError('invalid_range');
  const picked = input.items?.length ? input.items : null;
  if (picked && picked.some((i) => i.date < input.from || i.date > input.to)) throw new RuleError('invalid_range');
  // What the owner saw: the money of the days not paid yet (of the people's days picked, when picked).
  const seen = await loadPayrollDetail(tx, actor, { from: input.from, to: input.to, operation: op.code });
  if (picked) {
    const want = new Set(picked.map((i) => `${i.date}|${i.payeeId}`));
    const lines = seen.people.flatMap((p) => [
      ...p.days.map((d) => ({ k: `${d.date}|${p.payeeId}`, state: d.state, cents: d.workCents + d.bonusCents, missingRate: d.missingRate })),
      ...p.extras.map((x) => ({ k: `${x.date}|${p.payeeId}`, state: x.state, cents: x.payCents, missingRate: false })),
    ]).filter((l) => want.has(l.k));
    const taken = (s: string) => s === 'paid' || s === 'in_payment';
    const found = new Set(lines.filter((l) => !taken(l.state)).map((l) => l.k));
    if (lines.some((l) => taken(l.state))) throw new RuleError('dates_already_paid');
    if (found.size !== want.size) throw new RuleError('nothing_to_pay');
    if (lines.some((l) => l.missingRate)) throw new RuleError('run_not_ready');
    if (lines.reduce((s, l) => s + l.cents, 0) !== input.expectedCents) throw new RuleError('total_changed');
  } else {
    const unpaid = seen.payments.find((x) => x.operation === op.code)?.unpaidCents ?? 0;
    const open = (s: string) => s === 'not_approved' || s === 'approved';
    if (unpaid !== input.expectedCents) throw new RuleError('total_changed');
    if (unpaid === 0 && !seen.people.some((p) => open(p.state))) throw new RuleError('nothing_to_pay');
    if (seen.people.some((p) => p.days.some((d) => open(d.state) && d.missingRate))) throw new RuleError('run_not_ready');
  }

  const open = await openPayment(tx, op.id);
  // A reopened payment for other dates is finished first: approving these dates must not move it (Dec 9 2026).
  if (open?.run && (open.period.startDate !== input.from || open.period.endDate !== input.to)) throw new RuleError('payment_reopened_other');
  if (picked) await approvePersonDays(tx, actor, { operation: op.code, items: picked });
  else await approveDays(tx, actor, { operation: op.code, from: input.from, to: input.to });

  let runId: string;
  if (open) {
    runId = `${op.code}-x${open.period.id}`;
    if (open.period.startDate !== input.from || open.period.endDate !== input.to || open.period.includesEarlier) {
      const [after] = await tx.update(payPeriods).set({ startDate: input.from, endDate: input.to, includesEarlier: false }).where(eq(payPeriods.id, open.period.id)).returning();
      await audit(tx, { table: 'pay_periods', recordId: open.period.id, action: 'update', before: open.period, after, userId: actor.userId, source: actor.source });
    }
    // The repayments chosen now replace the ones put on it before.
    const old = await tx.delete(payAdjustments).where(and(eq(payAdjustments.payPeriodId, open.period.id), isNotNull(payAdjustments.loanId))).returning();
    if (old.length) await audit(tx, old.map((a) => ({ table: 'pay_adjustments', recordId: a.id, action: 'delete' as const, before: a, after: null, userId: actor.userId, source: actor.source })));
  } else {
    runId = (await createPayment(tx, actor, { operation: op.code, from: input.from, to: input.to, includesEarlier: false })).runId;
  }
  for (const d of input.deductions) if (d.amountCents > 0) await deductLoan(tx, actor, { loanId: d.loanId, runId, amountCents: d.amountCents });

  const only = picked ? new Set(picked.map((i) => `${i.date}|${i.payeeId}`)) : undefined;
  const payCents = await livePayCents(tx, runId, only);
  const run = await approveRun(tx, actor, runId, payCents, new Date(), only);
  return { runId, payCents, runStatus: run.status };
}

/**
 * "Edit this payment" (decided Dec 9 2026): reopens an approved payment that isn't marked paid and takes back the
 * approval of its days, so its work, bonuses and extra jobs can change; it is approved again from Payroll.
 */
export async function editPayment(tx: Tx, actor: Actor, runId: string) {
  assertCan(actor, 'payroll.reopen');
  const days = await tx.select().from(approvedDays).innerJoin(payrollRuns, eq(payrollRuns.id, approvedDays.payrollRunId))
    .innerJoin(payPeriods, eq(payPeriods.id, payrollRuns.payPeriodId))
    .where(eq(payPeriods.id, runId.split('-x')[1] ?? '00000000-0000-0000-0000-000000000000'));
  await reopenRun(tx, actor, runId);
  const ids = days.map((d) => d.approved_days.id);
  if (ids.length) {
    const removed = await tx.delete(approvedDays).where(inArray(approvedDays.id, ids)).returning();
    await audit(tx, removed.map((r) => ({ table: 'approved_days', recordId: r.id, action: 'delete' as const, before: r, after: null, userId: actor.userId, source: actor.source })));
  }
  return { runId, days: ids.length };
}

/** A bonus on one person's day, for any client (the day must not be approved). Replaces that day's bonus. */
export async function setDayBonus(tx: Tx, actor: Actor, input: { operation: string; date: string; driverId?: string; contractorId?: string; bonusCents: number; reason?: string | null }) {
  assertCan(actor, 'payroll.approve');
  const op = await getOperation(tx, input.operation);
  if (!Number.isInteger(input.bonusCents) || input.bonusCents < 0) throw new RuleError('invalid_amount');
  const [day] = await tx.select().from(executionView).where(and(
    eq(executionView.operationId, op.id), eq(executionView.date, input.date), eq(executionView.kind, 'route'),
    input.driverId ? eq(executionView.payeeDriverId, input.driverId) : eq(executionView.payeeContractorId, input.contractorId ?? '00000000-0000-0000-0000-000000000000')));
  await assertNotLocked(tx, op, input.date, day?.payeeId);
  if (!day?.payeeId) throw new RuleError('not_found');
  const { after } = await setManualBonus(tx, actor, { executionId: day.id, payeeId: day.payeeId, amountCents: input.bonusCents, reason: input.reason });
  return { bonusCents: Number(after?.amountCents ?? 0) };
}

