import type { Tx } from '~/db/client';
import { assertCan, type Actor } from './actor';
import { listRuns, personPay } from './payroll';
import { loadSettlements } from './settlements';

const overlaps = (a: string | null, b: string | null, from: string, to: string) => !!a && !!b && a <= to && b >= from;

/**
 * The money side of the history (client request, Dec 9 2026), for the same dates and client as the rest:
 * payments to drivers whose dates touch the period (one person picked: what that person earned and was paid),
 * and what clients owe and paid for work in the period. Money roles only.
 */
export async function loadHistoryMoney(tx: Tx, actor: Actor, input: { from: string; to: string; operation?: string; driverId?: string }, today: string) {
  assertCan(actor, 'money.view');
  const { from, to } = input;
  const runs = (await listRuns(tx, actor)).runs
    .filter((r) => (!input.operation || r.operation === input.operation) && overlaps(r.paidDays.first ?? r.period.start, r.period.end, from, to))
    .filter((r) => r.payCents > 0 || r.status === 'approved' || r.status === 'paid')
    .map((r) => ({ runId: r.runId, operation: r.operation, start: r.paidDays.first ?? r.period.start, end: r.period.end, status: r.status, payCents: r.payCents, bonusCents: r.bonusCents, approvedAt: r.approvedAt, approvedBy: r.approvedBy, paidAt: r.paidAt }));
  const sum = <T,>(xs: T[], f: (x: T) => number | null | undefined) => xs.reduce((s, x) => s + (f(x) ?? 0), 0);
  const payments = {
    runs,
    paidCents: sum(runs.filter((r) => r.status === 'paid'), (r) => r.payCents),
    toPayCents: sum(runs.filter((r) => r.status === 'approved'), (r) => r.payCents),
    openCents: sum(runs.filter((r) => r.status !== 'approved' && r.status !== 'paid'), (r) => r.payCents),
  };
  const person = input.driverId ? await personPay(tx, actor, input.driverId, from, to) : null;

  const st = await loadSettlements(tx, actor, today, input.operation ?? 'all');
  // A client line belongs to the period by the dates it bills; an extra job by its date; else by when it's due.
  const lines = st.lines.filter((l) => l.periodStart && l.periodEnd ? overlaps(l.periodStart, l.periodEnd, from, to) : (() => { const d = l.job?.date ?? l.expectedDate; return !!d && d >= from && d <= to; })());
  const received = st.payments.filter((p) => p.receivedOn >= from && p.receivedOn <= to);
  const collections = {
    lines,
    received,
    expectedCents: sum(lines, (l) => l.expectedCents),
    receivedCents: sum(lines, (l) => l.receivedCents),
    missingCents: sum(lines.filter((l) => l.status !== 'paid'), (l) => l.missingCents),
    late: lines.filter((l) => l.status === 'late').length,
    receivedInPeriodCents: sum(received, (p) => p.amountCents),
  };
  return { payments, person, collections };
}
