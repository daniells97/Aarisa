import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { approvedDays, extraJobView, operations, payPeriods, payrollLines, payrollRuns, routes, serviceTiers, serviceTypes, users } from '~/db/schema';
import { can } from '~/domain/permissions';
import { approvalLookup, dayApprovalState } from './approvals';
import { payeeIdsByKey } from './executions';
import { payeeKey } from '~/domain/payroll';
import { assertCan, type Actor } from './actor';
import { loansOf } from './driver-ledger';
import { listOperations } from './ops';
import { workItems } from './payroll';
import { payeeNameMaps } from './people';

/** Longest range the payroll detail reads at once. */
export const PAYROLL_DETAIL_MAX_DAYS = 366;

/** not_approved; approved (not in a payment yet); in_payment (in an approved payment, that person not paid yet); paid. */
type DayState = 'not_approved' | 'approved' | 'in_payment' | 'paid';
const inPayment = (s: DayState) => s === 'in_payment' || s === 'paid';

/**
 * Payroll by driver for any dates and one client or all of them (client request, Dec 9 2026): each person's
 * routes and days, extra jobs, bonuses, loans and advances, and where the money stands (not approved, approved
 * to pay, paid). It reads the same work and rates as a payment; it changes nothing. What the client pays and the
 * profit are added for roles that see money only (Dec 14 2026); dispatchers get the same screen without them.
 */
export async function loadPayrollDetail(tx: Tx, actor: Actor, input: { from: string; to: string; operation?: string }) {
  assertCan(actor, 'payroll.view');
  const showMoney = can(actor.role, 'money.view');
  const ops = (await listOperations(tx, { withClosed: true })).filter((o) => !input.operation || o.code === input.operation);
  const names = await payeeNameMaps(tx);
  const payeeOfKey = await payeeIdsByKey(tx);

  type Person = {
    key: string; driverId: string | null; contractorId: string | null; name: string; contractor: boolean;
    clients: Set<string>;
    revenueCents: number; costCents: number; revenueUnknown: boolean;
    routes: Map<string, { client: string; code: string; days: number; units: number; payCents: number }>;
    days: { date: string; client: string; route: string | null; units: number; workCents: number; bonusCents: number; bonusReason: string | null; state: DayState; missingRate: boolean }[];
    extras: { date: string; client: string; service: string; serviceEs: string | null; order: string | null; note: string | null; payCents: number; state: DayState }[];
  };
  const people = new Map<string, Person>();
  // Per client: the money of the days not paid yet, and days without a rate among them.
  const perClient = new Map<string, { unpaidCents: number; unpaidDays: Set<string>; missingRate: number; people: Set<string> }>();
  // Per client: what it pays (its report's amount, else the client rate) against what its work pays the drivers.
  const moneyOf = new Map<string, { revenueCents: number; payCents: number; unknown: boolean }>();
  // Rates missing, per client, service and tier: the first and last day that needs it (to open that rate).
  const missing = new Map<string, { operation: string; serviceTypeId: string; tierId: string | null; first: string; last: string; days: number }>();

  for (const op of ops) {
    const { items } = await workItems(tx, op, input.from, input.to);
    if (!items.length) continue;
    const approved = await tx.select({ id: approvedDays.id, date: approvedDays.date, payeeId: approvedDays.payeeId, runId: approvedDays.payrollRunId, runStatus: payrollRuns.status })
      .from(approvedDays).leftJoin(payrollRuns, eq(payrollRuns.id, approvedDays.payrollRunId))
      .where(and(eq(approvedDays.operationId, op.id), gte(approvedDays.date, input.from), lte(approvedDays.date, input.to)));
    // A person's day: their own approval (only some people approved that day, Dec 16 2026) or the whole day's.
    const approvalOf = approvalLookup(approved);
    const statusOf = new Map(approved.map((a) => [a.id, a.runStatus]));
    // Paid driver by driver (Dec 16 2026): a person's day in an approved payment is paid once their line is.
    const runIds = [...new Set(approved.map((a) => a.runId).filter((x): x is string => !!x))];
    const linePaid = new Set(runIds.length ? (await tx.select({ runId: payrollLines.runId, payeeId: payrollLines.payeeId }).from(payrollLines)
      .where(and(inArray(payrollLines.runId, runIds), isNotNull(payrollLines.paidAt)))).map((l) => `${l.runId}|${l.payeeId}`) : []);
    const stateFor = (date: string, key: string): DayState => {
      const payeeId = payeeOfKey.get(key);
      const a = approvalOf(date, payeeId);
      if (!a) return 'not_approved';
      const st = statusOf.get(a.id);
      if (st !== 'approved' && st !== 'paid') return 'approved';
      return st === 'paid' || linePaid.has(`${a.runId}|${payeeId}`) ? 'paid' : 'in_payment';
    };
    const routeIds = [...new Set(items.map((i) => i.routeId).filter((x): x is string => !!x))];
    const codes = new Map(routeIds.length ? (await tx.select({ id: routes.id, code: routes.code }).from(routes).where(inArray(routes.id, routeIds))).map((r) => [r.id, r.code]) : []);
    const jobIds = [...new Set(items.map((i) => i.extraJobId).filter((x): x is string => !!x))];
    const jobs = new Map(jobIds.length ? (await tx.select({ id: extraJobView.id, order: extraJobView.orderNumber, note: extraJobView.note, service: serviceTypes.name, serviceEs: serviceTypes.nameEs })
      .from(extraJobView).innerJoin(serviceTypes, eq(serviceTypes.id, extraJobView.serviceTypeId)).where(inArray(extraJobView.id, jobIds))).map((j) => [j.id, j]) : []);

    for (const i of items) {
      if (i.correction) continue;
      const key = payeeKey(i);
      const p: Person = people.get(key) ?? {
        key, driverId: i.driverId, contractorId: i.contractorId, contractor: !!i.contractorId,
        name: (i.driverId ? names.driver.get(i.driverId) : i.contractorId ? names.contractor.get(i.contractorId) : null) ?? '',
        clients: new Set<string>(), routes: new Map(), days: [], extras: [], revenueCents: 0, costCents: 0, revenueUnknown: false,
      };
      p.clients.add(op.code);
      p.revenueCents += i.revenueCents; p.costCents += i.payCents;
      if (i.revenueUnknown) p.revenueUnknown = true;
      const m = moneyOf.get(op.code) ?? moneyOf.set(op.code, { revenueCents: 0, payCents: 0, unknown: false }).get(op.code)!;
      m.revenueCents += i.revenueCents; m.payCents += i.payCents;
      if (i.revenueUnknown) m.unknown = true;
      const state = stateFor(i.date, key);
      const pc = perClient.get(op.code) ?? perClient.set(op.code, { unpaidCents: 0, unpaidDays: new Set(), missingRate: 0, people: new Set() }).get(op.code)!;
      pc.people.add(key);
      if (!inPayment(state)) { pc.unpaidCents += i.payCents; pc.unpaidDays.add(i.date); if (i.missingRate) pc.missingRate++; }
      for (const m of i.missingRates ?? []) {
        const mk = `${op.code}|${m.serviceTypeId}|${m.tierId ?? ''}`;
        const e = missing.get(mk) ?? { operation: op.code, serviceTypeId: m.serviceTypeId, tierId: m.tierId, first: i.date, last: i.date, days: 0 };
        e.days++; if (i.date < e.first) e.first = i.date; if (i.date > e.last) e.last = i.date;
        missing.set(mk, e);
      }
      if (i.extraJob) {
        const j = i.extraJobId ? jobs.get(i.extraJobId) : undefined;
        p.extras.push({ date: i.date, client: op.code, service: j?.service ?? '', serviceEs: j?.serviceEs ?? null, order: j?.order ?? null, note: j?.note ?? null, payCents: i.payCents, state });
      } else {
        const code = i.routeId ? codes.get(i.routeId) ?? null : null;
        const units = i.packages + i.stops;
        p.days.push({ date: i.date, client: op.code, route: code, units, workCents: i.payCents - i.bonusCents, bonusCents: i.bonusCents, bonusReason: i.bonusReason ?? null, state, missingRate: i.missingRate });
        const rk = `${op.code}|${code ?? ''}`;
        const r = p.routes.get(rk) ?? { client: op.code, code: code ?? '', days: 0, units: 0, payCents: 0 };
        r.days++; r.units += units; r.payCents += i.payCents - i.bonusCents;
        p.routes.set(rk, r);
      }
      people.set(key, p);
    }
  }

  // Loans and advances: what each driver still owes, what was given and what was taken back in these dates.
  const driverIds = [...people.values()].map((p) => p.driverId).filter((x): x is string => !!x);
  const loans = await loansOf(tx, driverIds);
  const loanOf = new Map<string, { owedCents: number; givenCents: number; repaidCents: number; items: { id: string; kind: string; givenOn: string; amountCents: number; balanceCents: number; note: string | null; repaidInRangeCents: number }[] }>();
  for (const l of loans) {
    const repaidIn = l.repayments.filter((r) => r.periodStart && r.periodStart <= input.to && (r.periodEnd ?? r.periodStart) >= input.from).reduce((s, r) => s + r.amountCents, 0);
    const given = l.givenOn >= input.from && l.givenOn <= input.to;
    if (l.balanceCents <= 0 && !given && !repaidIn) continue;
    const e = loanOf.get(l.driverId) ?? { owedCents: 0, givenCents: 0, repaidCents: 0, items: [] };
    e.owedCents += Math.max(0, l.balanceCents);
    if (given) e.givenCents += l.amountCents;
    e.repaidCents += repaidIn;
    e.items.push({ id: l.id, kind: l.kind, givenOn: l.givenOn, amountCents: l.amountCents, balanceCents: l.balanceCents, note: l.note, repaidInRangeCents: repaidIn });
    loanOf.set(l.driverId, e);
  }

  const sum = <T,>(xs: T[], f: (x: T) => number) => xs.reduce((s, x) => s + f(x), 0);
  const list = [...people.values()].map((p) => {
    const days = p.days.sort((a, b) => a.date.localeCompare(b.date) || a.client.localeCompare(b.client));
    const extras = p.extras.sort((a, b) => a.date.localeCompare(b.date));
    const all = [...days.map((d) => ({ state: d.state, cents: d.workCents + d.bonusCents })), ...extras.map((x) => ({ state: x.state, cents: x.payCents }))];
    const loan = p.driverId ? loanOf.get(p.driverId) ?? null : null;
    const grossCents = sum(all, (x) => x.cents);
    return {
      key: p.key, payeeId: payeeOfKey.get(p.key) ?? null, driverId: p.driverId, contractorId: p.contractorId, name: p.name, contractor: p.contractor,
      clients: [...p.clients].sort(),
      routes: [...p.routes.values()].sort((a, b) => a.client.localeCompare(b.client) || a.code.localeCompare(b.code)),
      days, extras,
      routeDays: days.length,
      units: sum(days, (d) => d.units),
      workCents: sum(days, (d) => d.workCents),
      bonusCents: sum(days, (d) => d.bonusCents),
      extraCents: sum(extras, (x) => x.payCents),
      grossCents,
      repaidCents: loan?.repaidCents ?? 0,
      netCents: grossCents - (loan?.repaidCents ?? 0),
      notApprovedCents: sum(all.filter((x) => x.state === 'not_approved'), (x) => x.cents),
      approvedCents: sum(all.filter((x) => x.state === 'approved' || x.state === 'in_payment'), (x) => x.cents),
      paidCents: sum(all.filter((x) => x.state === 'paid'), (x) => x.cents),
      missingRateDays: days.filter((d) => d.missingRate).length,
      // What the person's work left Aarisa (what the client pays − what the person gets); money roles, when known.
      profitCents: showMoney && !p.revenueUnknown && !days.some((d) => d.missingRate) ? p.revenueCents - p.costCents : null,
      // The person's state goes by their days, not by money (a day without a rate is $0 but still not approved).
      state: (all.some((x) => x.state === 'not_approved') ? 'not_approved' : all.some((x) => x.state === 'approved') ? 'approved' : all.some((x) => x.state === 'in_payment') ? 'in_payment' : 'paid') as DayState,
      loans: loan,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));

  // Payments of each client in these dates (client request, Dec 9 2026): what is left to pay and can be approved
  // here, the payments approved or paid, and the payment being prepared.
  const owner = can(actor.role, 'payroll.approve');
  // Dispatchers see what each driver gets but never take the payroll file away (payroll.export).
  const canExport = can(actor.role, 'payroll.export');
  const payments = [];
  for (const op of ops) {
    const pc = perClient.get(op.code);
    const runs = await tx.select({ period: payPeriods, run: payrollRuns, by: users.name }).from(payPeriods)
      .leftJoin(payrollRuns, eq(payrollRuns.payPeriodId, payPeriods.id)).leftJoin(users, eq(users.id, payrollRuns.approvedBy))
      .where(and(eq(payPeriods.operationId, op.id), eq(payPeriods.kind, 'payment'), lte(payPeriods.startDate, input.to), gte(payPeriods.endDate, input.from)));
    const done = runs.filter((r) => r.run && (r.run.status === 'approved' || r.run.status === 'paid'));
    const doneIds = done.map((r) => r.run!.id);
    const counts = new Map(doneIds.length ? (await tx.select({ runId: payrollLines.runId, lines: sql<number>`count(*)::int`, paid: sql<number>`count(${payrollLines.paidAt})::int` })
      .from(payrollLines).where(inArray(payrollLines.runId, doneIds)).groupBy(payrollLines.runId)).map((c) => [c.runId, c]) : []);
    if (!pc && !done.length) continue;
    const open = await openPayment(tx, op.id);
    const approval = pc?.unpaidDays.size ? await dayApprovalState(tx, actor, { operation: op.code, from: input.from, to: input.to }) : null;
    payments.push({
      operation: op.code, name: op.name,
      unpaidCents: pc?.unpaidCents ?? 0, unpaidDays: pc?.unpaidDays.size ?? 0, people: pc?.people.size ?? 0, missingRate: pc?.missingRate ?? 0,
      blockers: approval?.blockers ?? { openExceptions: 0, openDates: [] as string[], missingReport: [] as string[] },
      noCode: approval?.noCode ?? [],
      open: open ? { runId: `${op.code}-x${open.period.id}`, start: open.period.startDate, end: open.period.endDate, reopened: !!open.run } : null,
      done: done.map((r) => ({
        runId: `${op.code}-x${r.period.id}`, start: r.period.startDate, end: r.period.endDate, status: r.run!.status as 'approved' | 'paid',
        payCents: Number((r.run!.totals as { payCents?: number } | null)?.payCents ?? 0), by: r.by, at: r.run!.approvedAt?.toISOString() ?? null, paidAt: r.run!.paidAt?.toISOString() ?? null,
        lines: counts.get(r.run!.id)?.lines ?? 0, paidLines: counts.get(r.run!.id)?.paid ?? 0,
      })).sort((a, b) => a.start.localeCompare(b.start)),
    });
  }
  const svcIds = [...new Set([...missing.values()].map((m) => m.serviceTypeId))];
  const svcNames = new Map(svcIds.length ? (await tx.select({ id: serviceTypes.id, name: serviceTypes.name, nameEs: serviceTypes.nameEs }).from(serviceTypes).where(inArray(serviceTypes.id, svcIds))).map((x) => [x.id, x]) : []);
  const tierIds = [...new Set([...missing.values()].map((m) => m.tierId).filter((x): x is string => !!x))];
  const tierNames = new Map(tierIds.length ? (await tx.select({ id: serviceTiers.id, name: serviceTiers.name }).from(serviceTiers).where(inArray(serviceTiers.id, tierIds))).map((x) => [x.id, x.name]) : []);
  const missingRates = [...missing.values()].map((m) => ({
    ...m, service: svcNames.get(m.serviceTypeId)?.name ?? '', serviceEs: svcNames.get(m.serviceTypeId)?.nameEs ?? null, tier: m.tierId ? tierNames.get(m.tierId) ?? null : null,
  })).sort((a, b) => a.operation.localeCompare(b.operation) || a.first.localeCompare(b.first));

  // Loan repayments already put on the payment being prepared, so the approve window starts from them.
  const openPeriods = new Set(payments.map((x) => x.open?.runId.split('-x')[1]).filter(Boolean));
  const onOpen = new Map(loans.map((l) => [l.id, l.repayments.filter((r) => r.periodId && openPeriods.has(r.periodId)).reduce((s, r) => s + r.amountCents, 0)]));

  // Approved payments not marked paid that fall outside these dates (Dec 16 2026): a reminder on top, so none is
  // forgotten; the ones inside these dates are already in "Payments of these dates".
  const unpaidElsewhere = (await tx.select({ op: operations.code, period: payPeriods, run: payrollRuns }).from(payPeriods)
    .innerJoin(payrollRuns, eq(payrollRuns.payPeriodId, payPeriods.id)).innerJoin(operations, eq(operations.id, payPeriods.operationId))
    .where(and(inArray(payPeriods.operationId, ops.map((o) => o.id)), eq(payPeriods.kind, 'payment'), eq(payrollRuns.status, 'approved'),
      or(lt(payPeriods.endDate, input.from), gt(payPeriods.startDate, input.to)))))
    .map((r) => ({ runId: `${r.op}-x${r.period.id}`, operation: r.op, start: r.period.startDate, end: r.period.endDate,
      payCents: Number((r.run.totals as { payCents?: number } | null)?.payCents ?? 0) }))
    .sort((a, b) => a.start.localeCompare(b.start));

  return {
    from: input.from, to: input.to, operation: input.operation ?? null,
    payments, owner, canExport, missingRates, unpaidElsewhere,
    clientNames: Object.fromEntries(ops.map((o) => [o.code, o.name])) as Record<string, string>,
    deductedOnOpen: Object.fromEntries([...onOpen].filter(([, v]) => v > 0)),
    clients: ops.map((o) => o.code),
    people: list,
    // Money roles only: the clients whose revenue is known add up; the others are named, never counted as $0.
    money: showMoney ? (() => {
      const known = [...moneyOf].filter(([, m]) => !m.unknown);
      const revenueCents = sum(known, ([, m]) => m.revenueCents);
      const payCents = sum(known, ([, m]) => m.payCents);
      return {
        revenueCents, payCents, profitCents: revenueCents - payCents, hasKnown: known.length > 0,
        unknown: [...moneyOf].filter(([, m]) => m.unknown).map(([code]) => ops.find((o) => o.code === code)?.name ?? code),
      };
    })() : null,
    totals: {
      people: list.length,
      routeDays: sum(list, (p) => p.routeDays),
      units: sum(list, (p) => p.units),
      extraJobs: sum(list, (p) => p.extras.length),
      workCents: sum(list, (p) => p.workCents),
      bonusCents: sum(list, (p) => p.bonusCents),
      extraCents: sum(list, (p) => p.extraCents),
      grossCents: sum(list, (p) => p.grossCents),
      repaidCents: sum(list, (p) => p.repaidCents),
      netCents: sum(list, (p) => p.netCents),
      notApprovedCents: sum(list, (p) => p.notApprovedCents),
      approvedCents: sum(list, (p) => p.approvedCents),
      paidCents: sum(list, (p) => p.paidCents),
      owedCents: sum(list, (p) => p.loans?.owedCents ?? 0),
      missingRateDays: sum(list, (p) => p.missingRateDays),
    },
  };
}

/** The payment of a client still being prepared (never approved, or reopened), if any. */
export async function openPayment(tx: Tx, operationId: string) {
  const [row] = await tx.select({ period: payPeriods, run: payrollRuns }).from(payPeriods).leftJoin(payrollRuns, eq(payrollRuns.payPeriodId, payPeriods.id))
    .where(and(eq(payPeriods.operationId, operationId), eq(payPeriods.kind, 'payment'), or(isNull(payrollRuns.id), eq(payrollRuns.status, 'reopened'))));
  return row ?? null;
}

