import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { approvedDays, executionView, extraJobView, payAdjustments, payrollLines, routes, serviceTiers, serviceTypes, users, workRecords } from '~/db/schema';
import { payeeKey } from '~/domain/payroll';
import { rateFor } from '~/domain/rates';
import { assertCan, type Actor } from './actor';
import { loansOf } from './driver-ledger';
import { RuleError } from './errors';
import { payeeRefs } from './executions';
import { contractorProfiles, driverProfiles } from './people';
import { frozenStatus, resolve } from './payroll';
import { todayLA } from '~/domain/dates';
import { valuationContext } from './valuation';

/**
 * Everything an approved payment paid, person by person, so a driver can see why they got that amount (client
 * request, Dec 16 2026): each day's pieces of each service × the rate used (their own or the general one), the
 * bonuses with their reason, extra jobs, corrections of earlier payments, loan repayments with the balance before
 * and after, and the net. It reads what was frozen at approval. Driver pay only: no client rates, revenue or profit.
 */
export async function paymentStatement(tx: Tx, actor: Actor, runId: string) {
  assertCan(actor, 'payroll.view');
  const { op, period, run } = await resolve(tx, runId);
  if (!run || !frozenStatus(run)) throw new RuleError('not_approved');
  const refs = await payeeRefs(tx);
  const keyOf = (payeeId: string) => { const r = refs.get(payeeId); return r ? payeeKey(r) : ''; };

  // What it paid: the approved units (whole days or one person's day) marked with this payment.
  const units = await tx.select({ date: approvedDays.date, payeeId: approvedDays.payeeId }).from(approvedDays).where(eq(approvedDays.payrollRunId, run.id));
  const whole = new Set(units.filter((u) => !u.payeeId).map((u) => u.date));
  const own = new Set(units.filter((u) => u.payeeId).map((u) => `${u.date}|${u.payeeId}`));
  const dates = [...new Set(units.map((u) => u.date))];
  const executions = dates.length ? (await tx.select().from(executionView).where(and(eq(executionView.operationId, op.id), inArray(executionView.date, dates))))
    .filter((e) => e.payeeId && (whole.has(e.date) || own.has(`${e.date}|${e.payeeId}`))) : [];
  const execById = new Map(executions.map((e) => [e.id, e]));

  // Work frozen on this payment: pieces, the rate and the money copied at approval.
  const work = await tx.select({ w: workRecords, service: serviceTypes.name, serviceEs: serviceTypes.nameEs, tier: serviceTiers.name })
    .from(workRecords).innerJoin(serviceTypes, eq(serviceTypes.id, workRecords.serviceTypeId)).leftJoin(serviceTiers, eq(serviceTiers.id, workRecords.tierId))
    .where(eq(workRecords.payrollRunId, run.id));
  const routeIds = [...new Set(executions.map((e) => e.routeId).filter((x): x is string => !!x))];
  const codes = new Map(routeIds.length ? (await tx.select({ id: routes.id, code: routes.code }).from(routes).where(inArray(routes.id, routeIds))).map((r) => [r.id, r.code]) : []);
  const jobIds = work.map((x) => x.w.extraJobId).filter((x): x is string => !!x);
  const jobs = new Map(jobIds.length ? (await tx.select({ id: extraJobView.id, order: extraJobView.orderNumber, note: extraJobView.note }).from(extraJobView).where(inArray(extraJobView.id, jobIds))).map((j) => [j.id, j]) : []);
  // Their own rate or the general one, for each line.
  const ctx = await valuationContext(tx, op.id);
  const ownRateIds = new Set(ctx.rows.filter((r) => r.payeeId).map((r) => r.id));

  // Bonuses on the days paid (manual or from the client's report), with their reason.
  const bonuses = executions.length ? await tx.select().from(payAdjustments)
    .where(and(inArray(payAdjustments.executionId, executions.map((e) => e.id)), eq(payAdjustments.status, 'confirmed'), isNull(payAdjustments.loanId), eq(payAdjustments.late, false))) : [];
  // On the payment itself: loan repayments and corrections of earlier payments.
  const onPayment = await tx.select().from(payAdjustments).where(and(eq(payAdjustments.payPeriodId, period.id), eq(payAdjustments.status, 'confirmed')));
  const correctionDays = onPayment.filter((a) => a.executionId).map((a) => a.executionId!);
  const correctionExec = new Map(correctionDays.length ? (await tx.select({ id: executionView.id, date: executionView.date }).from(executionView).where(inArray(executionView.id, correctionDays))).map((e) => [e.id, e.date]) : []);
  const lines = await tx.select().from(payrollLines).where(eq(payrollLines.runId, run.id));
  const payers = [...new Set(lines.map((l) => l.paidBy).filter((x): x is string => !!x))];
  const userName = new Map(payers.length ? (await tx.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, payers))).map((u) => [u.id, u.name]) : []);

  const driverIds = lines.map((l) => refs.get(l.payeeId)?.driverId).filter((x): x is string => !!x);
  const contractorIds = lines.map((l) => refs.get(l.payeeId)?.contractorId).filter((x): x is string => !!x);
  const drivers = new Map((driverIds.length ? await driverProfiles(tx, todayLA(), driverIds) : []).map((d) => [d.id, d]));
  const contractors = new Map((contractorIds.length ? await contractorProfiles(tx, { ids: contractorIds }) : []).map((c) => [c.id, c]));
  const loans = new Map((driverIds.length ? await loansOf(tx, driverIds) : []).map((l) => [l.id, l]));

  const people = lines.map((line) => {
    const ref = refs.get(line.payeeId)!;
    const key = payeeKey(ref);
    const d = ref.driverId ? drivers.get(ref.driverId) : undefined;
    const c = ref.contractorId ? contractors.get(ref.contractorId) : undefined;
    const mine = (payeeId: string | null) => payeeId === line.payeeId;
    const pieces = work.filter((x) => !x.w.extraJobId && mine(execById.get(x.w.executionId)?.payeeId ?? null)).map((x) => {
      const e = execById.get(x.w.executionId)!;
      const r = rateFor(ctx.rows, x.w.serviceTypeId, x.w.tierId, line.payeeId, e.date);
      return {
        date: e.date, route: e.routeId ? codes.get(e.routeId) ?? null : null, service: x.service, serviceEs: x.serviceEs, tier: x.tier,
        pieces: x.w.pieces, rateCents: Number(x.w.driverRateCents ?? 0), payCents: Number(x.w.driverPayCents ?? 0),
        ownRate: r.ok ? ownRateIds.has(r.rateId) : false,
      };
    }).sort((a, b) => a.date.localeCompare(b.date) || (a.route ?? '').localeCompare(b.route ?? ''));
    const extras = work.filter((x) => x.w.extraJobId && mine(execById.get(x.w.executionId)?.payeeId ?? null)).map((x) => {
      const e = execById.get(x.w.executionId)!;
      const j = jobs.get(x.w.extraJobId!);
      return { date: e.date, service: x.service, serviceEs: x.serviceEs, order: j?.order ?? null, note: j?.note ?? null, payCents: Number(x.w.driverPayCents ?? 0) };
    }).sort((a, b) => a.date.localeCompare(b.date));
    const bonus = bonuses.filter((b) => mine(b.payeeId)).map((b) => {
      const e = execById.get(b.executionId!);
      return { date: e?.date ?? '', route: e?.routeId ? codes.get(e.routeId) ?? null : null, amountCents: Number(b.amountCents), reason: b.reason ?? null };
    }).sort((a, b) => a.date.localeCompare(b.date));
    const corrections = onPayment.filter((a) => mine(a.payeeId) && !a.loanId).map((a) => ({
      date: a.executionId ? correctionExec.get(a.executionId) ?? null : null, amountCents: Number(a.amountCents), reason: a.reason ?? null,
    }));
    const repayments = onPayment.filter((a) => mine(a.payeeId) && a.loanId).map((a) => {
      const l = loans.get(a.loanId!);
      const all = l?.repayments ?? [];
      const at = a.createdAt.toISOString();
      const before = (l?.amountCents ?? 0) - all.filter((r) => r.at < at).reduce((s, r) => s + r.amountCents, 0);
      const taken = -Number(a.amountCents);
      return { kind: l?.kind ?? 'loan', givenOn: l?.givenOn ?? null, note: l?.note ?? null, amountCents: l?.amountCents ?? 0, beforeCents: before, takenCents: taken, afterCents: before - taken };
    });
    const sum = <T,>(xs: T[], fn: (x: T) => number) => xs.reduce((s, x) => s + fn(x), 0);
    const workCents = sum(pieces, (x) => x.payCents);
    const bonusCents = sum(bonus, (x) => x.amountCents);
    const extraCents = sum(extras, (x) => x.payCents);
    const correctionsCents = sum(corrections, (x) => x.amountCents);
    const loansCents = sum(repayments, (x) => x.takenCents);
    return {
      key, driverId: ref.driverId, contractorId: ref.contractorId, contractor: !!ref.contractorId,
      name: d?.fullName ?? c?.name ?? '', code: d?.hovershipCode ?? '',
      days: new Set(pieces.map((x) => x.date)).size, pieces: sum(pieces, (x) => x.pieces),
      workCents, bonusCents, extraCents, correctionsCents,
      earnedCents: workCents + bonusCents + extraCents + correctionsCents,
      loansCents, netCents: Number(line.payCents),
      lines: pieces, bonuses: bonus, extras, corrections, repayments,
      paid: line.paidAt ? { at: line.paidAt.toISOString(), method: line.paidMethod, reference: line.paidReference, by: line.paidBy ? userName.get(line.paidBy) ?? null : null } : null,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return {
    runId, operation: op.code, operationName: op.name, start: period.startDate, end: period.endDate, status: run.status,
    approvedAt: run.approvedAt?.toISOString() ?? null, paidAt: run.paidAt?.toISOString() ?? null,
    approvedBy: run.approvedBy ? (await tx.select({ name: users.name }).from(users).where(eq(users.id, run.approvedBy)))[0]?.name ?? null : null,
    people,
  };
}
