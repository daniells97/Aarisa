import { and, eq, gte, inArray, isNotNull, lte, notInArray } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { exceptions, executionView, workView } from '~/db/schema';
import { addDays, firstWeekStartIn, weekStart } from '~/domain/dates';
import { can } from '~/domain/permissions';
import { assertCan, type Actor } from './actor';
import { hovershipRange, latestHovershipWeek, loadHovershipWeek } from './hovership';
import { listOperations } from './ops';
import { listRuns, rangePay } from './payroll';
import { loadTforceWeek } from './tforce';
import { loadSettlements } from './settlements';
import { olderOpen } from './reviews';

// Overview (spec 6.2) for both operations. Late payments join with Settlements in Phase 3.

/** Which client a need is about, and the ?op= its screens take (none for the first client of its kind). */
type OpRef = { operation: string; client: string; op?: string };

export type NeedItem =
  | { kind: 'late_payment'; operation: string; lineKind: string; periodStart: string | null; periodEnd: string | null; reference: string | null; missingCents: number; daysLate: number; count: number; lineId: string }
  | (OpRef & { kind: 'tforce_exceptions'; count: number; week: string })
  | (OpRef & { kind: 'older_open'; count: number; before: string })
  | (OpRef & { kind: 'unknown_codes'; count: number; week: string })
  | (OpRef & { kind: 'run_ready'; runId: string; start: string; end: string; payCents: number })
  | (OpRef & { kind: 'to_pay'; count: number; start: string; end: string })
  | (OpRef & { kind: 'missing_rates'; count: number; week: string })
  | (OpRef & { kind: 'lost_day'; name: string; date: string; packages: number; bonusCents: number; marginCents: number; count: number; week: string });

/** One client on the overview, whatever kind it is (client request, Dec 4 2026: a client added later shows here too). */
export type OverviewOp = {
  code: string; name: string; op?: string;
  kind: 'daily_list' | 'report_code';
  payCycle: string; termsDays: number; settlementKind: string;
  units: number; routeDays: number;
  revenueCents: number | null; driversCents: number | null; profitCents: number | null;
  /** Bonuses inside what drivers get; paid = the part of it in payments already marked paid; drivers = people who worked. */
  bonusCents: number | null; paidCents: number; drivers: number;
  open: number; ratesMissing: boolean; hasData: boolean;
};

/** Starts (Sundays) of the weeks that start in a month ("2026-11" → Nov 1, 8, 15, 22, 29). */
export function weeksStartingIn(month: string) {
  let start = firstWeekStartIn(month);
  const out: string[] = [];
  while (start.startsWith(month)) { out.push(start); start = addDays(start, 7); }
  return out;
}

export type OverviewPeriod = { week?: string; month?: string; from?: string; to?: string };

const daysIn = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1;
/** Longest date range the overview takes (a year). */
export const OVERVIEW_MAX_DAYS = 366;

/** Clients in the order of the daily tabs: the first daily-list one, the first report one, then the rest as added. */
export function overviewOrder<T extends { code: string; driverSource: string }>(ops: T[]) {
  const firstList = ops.find((o) => o.driverSource === 'daily_list')?.code;
  const firstReport = ops.find((o) => o.driverSource === 'report_code')?.code;
  const rank = (o: T) => (o.code === firstList ? 0 : o.code === firstReport ? 1 : 2);
  return ops.map((o, i) => ({ o, i })).sort((a, b) => rank(a.o) - rank(b.o) || a.i - b.i)
    .map(({ o }) => ({ ...o, op: o.code === firstList || o.code === firstReport ? undefined : o.code }));
}

/**
 * Overview for one week, a month (the weeks that start in it) or any dates (client request, Dec 9 2026). Every
 * figure is worked out on exactly those days, so a range of 10 days shows 10 days. Every active client is on
 * it: clients whose report names the driver like Hovership, and clients with a daily list like T-Force.
 */
export async function loadOverview(tx: Tx, actor: Actor, today: string, period: OverviewPeriod = {}) {
  assertCan(actor, 'payroll.view');
  const showMoney = can(actor.role, 'money.view');
  const ops = overviewOrder(await listOperations(tx));
  const reportOps = ops.filter((o) => o.driverSource === 'report_code');
  const listOps = ops.filter((o) => o.driverSource === 'daily_list');
  const latest = reportOps[0] ? await latestHovershipWeek(tx, today, reportOps[0].code) : weekStart(today);

  // The dates shown: a range as asked (at most a year), a month's weeks, or one week.
  let range: { from: string; to: string };
  let month: string | null = null;
  let mode: 'week' | 'month' | 'range' = 'week';
  let weekCount = 1;
  if (period.from && period.to && period.from <= period.to) {
    mode = 'range';
    range = { from: period.from, to: daysIn(period.from, period.to) > OVERVIEW_MAX_DAYS ? addDays(period.from, OVERVIEW_MAX_DAYS - 1) : period.to };
  } else if (period.month && weeksStartingIn(period.month).length) {
    mode = 'month'; month = period.month;
    const starts = weeksStartingIn(period.month);
    range = { from: starts[0]!, to: addDays(starts.at(-1)!, 6) };
    weekCount = starts.length;
  } else {
    const start = period.week ? weekStart(period.week) : latest; // any day of a week (old Monday links) shows that week
    range = { from: start, to: addDays(start, 6) };
  }
  const { from, to } = range;
  const length = daysIn(from, to);
  // Compared with the same number of days just before.
  const prev = { from: addDays(from, -length), to: addDays(from, -1) };
  const runs = await listRuns(tx, actor);

  const hov = new Map<string, Awaited<ReturnType<typeof hovershipRange>>>();
  for (const o of reportOps) hov.set(o.code, await hovershipRange(tx, from, to, o.code));
  // Daily-list clients: the client's report pieces per day, and what that work pays (rate valid each day).
  const listData = new Map<string, { perDay: Map<string, number>; routeDays: number; open: number; fig: Awaited<ReturnType<typeof rangePay>> }>();
  for (const o of listOps) {
    const recs = await tx.select({ date: workView.date, n: workView.pieces, ex: workView.executionId }).from(workView)
      .where(and(eq(workView.operationId, o.id), eq(workView.source, 'client_report'), gte(workView.date, from), lte(workView.date, to)));
    const perDay = new Map<string, number>();
    for (const r of recs) perDay.set(r.date, (perDay.get(r.date) ?? 0) + r.n);
    const open = (await tx.select({ id: exceptions.id }).from(exceptions)
      .where(and(eq(exceptions.operationId, o.id), eq(exceptions.status, 'open'), gte(exceptions.date, from), lte(exceptions.date, to)))).length;
    listData.set(o.code, { perDay, routeDays: new Set(recs.map((r) => r.ex)).size, open, fig: await rangePay(tx, o.code, from, to) });
  }
  let prevProfit: number | null = reportOps.length ? 0 : null;
  for (const o of reportOps) {
    const p = (await hovershipRange(tx, prev.from, prev.to, o.code)).totals.operationProfitCents;
    prevProfit = prevProfit == null ? null : prevProfit + p;
  }
  const sum = <T,>(xs: T[], f: (x: T) => number | null | undefined) => xs.reduce((s, x) => s + (f(x) ?? 0), 0);

  // People who worked in the period: everyone on a day's list or report who wasn't marked as not working.
  const worked = await tx.selectDistinct({ op: executionView.operationId, driver: executionView.payeeDriverId }).from(executionView)
    .where(and(inArray(executionView.operationId, ops.map((o) => o.id)), gte(executionView.date, from), lte(executionView.date, to),
      isNotNull(executionView.payeeDriverId), notInArray(executionView.status, ['off', 'no_driver'])));
  const peopleOf = (code: string) => new Set(worked.filter((x) => x.op === ops.find((o) => o.code === code)!.id).map((x) => x.driver!));

  const opFigures: OverviewOp[] = await Promise.all(ops.map(async (o) => {
    const base = { code: o.code, name: o.name, op: o.op, payCycle: o.payCycle, termsDays: o.paymentTermsDays, settlementKind: o.weeklySettlementKind };
    if (o.driverSource === 'report_code') {
      const h = hov.get(o.code)!;
      const x = h.totals;
      return {
        ...base, kind: 'report_code' as const,
        units: x.t13 + x.t4,
        routeDays: x.rows,
        revenueCents: showMoney ? x.revenueCents + x.stemCents : null,
        driversCents: x.driverPayCents,
        profitCents: showMoney ? x.operationProfitCents : null,
        bonusCents: x.bonusCents,
        // The part of the pay on days in payments already marked paid.
        paidCents: (await rangePay(tx, o.code, from, to)).paidCents,
        drivers: peopleOf(o.code).size,
        open: 0, ratesMissing: h.missingRates.length > 0, hasData: x.rows > 0,
      };
    }
    const d = listData.get(o.code)!;
    const ratesMissing = d.fig.missingRates > 0;
    // Pay and bonuses once its driver rates are in; revenue and profit once what the client pays is known too
    // (its report's amount or a client rate) for every route-day, never a made-up $0 revenue (Dec 14 2026).
    const known = !ratesMissing && d.fig.payCents > 0;
    const revenueKnown = known && d.fig.revenueUnknown === 0;
    return {
      ...base, kind: 'daily_list' as const,
      units: [...d.perDay.values()].reduce((a, b) => a + b, 0),
      routeDays: d.routeDays,
      revenueCents: showMoney && revenueKnown ? d.fig.revenueCents : null,
      driversCents: known ? d.fig.payCents : null,
      profitCents: showMoney && revenueKnown ? d.fig.revenueCents - d.fig.payCents : null,
      bonusCents: known ? d.fig.bonusCents : null,
      paidCents: known ? d.fig.paidCents : 0,
      drivers: peopleOf(o.code).size,
      open: d.open, ratesMissing, hasData: d.routeDays > 0,
    };
  }));

  // The week the "needs" are about: the one shown, or the week of the last day shown.
  const start = weekStart(to);
  const focus = {
    list: await Promise.all(listOps.map(async (o) => ({ o, w: await loadTforceWeek(tx, actor, start, o.code) }))),
    rep: await Promise.all(reportOps.map(async (o) => ({ o, w: await loadHovershipWeek(tx, actor, start, o.code) }))),
  };
  const ref = (o: (typeof ops)[number]) => ({ operation: o.code, client: o.name, op: o.op });
  // Most urgent first: things that block payroll, then payroll to approve, then money already lost.
  const needs: NeedItem[] = [];
  for (const { o, w } of focus.list) if (w.summary.open) needs.push({ ...ref(o), kind: 'tforce_exceptions', count: w.summary.open, week: start });
  // Differences left open in earlier weeks, not only the week shown.
  const older = await olderOpen(tx, start);
  for (const o of ops) if (older.get(o.id)) needs.push({ ...ref(o), kind: 'older_open', count: older.get(o.id)!, before: start });
  for (const { o, w } of focus.rep) {
    if (w.unknownCodes.length) needs.push({ ...ref(o), kind: 'unknown_codes', count: w.unknownCodes.length, week: start });
    if (w.missingRates) needs.push({ ...ref(o), kind: 'missing_rates', count: w.missingRates, week: start });
  }
  // Payroll: a payment ready to approve, or else approved days still to pay (owner only).
  if (can(actor.role, 'payroll.approve')) {
    for (const o of ops) {
      const info = runs.operations.find((x) => x.code === o.code);
      const run = info?.openRunId ? runs.runs.find((r) => r.runId === info.openRunId) : null;
      if (run && (run.status === 'ready' || run.status === 'reopened')) {
        needs.push({ ...ref(o), kind: 'run_ready', runId: run.runId, start: run.paidDays.first ?? run.period.start, end: run.period.end, payCents: run.payCents });
      } else if (!run && info?.unpaid) needs.push({ ...ref(o), kind: 'to_pay', count: info.unpaid.count, start: info.unpaid.first, end: info.unpaid.last });
    }
  }
  // Money already paid out and not collected comes right after payroll blockers (design 6.2).
  if (showMoney) {
    const late = (await loadSettlements(tx, actor, today)).lines.filter((l) => l.status === 'late' && (l.missingCents ?? 0) > 0).sort((a, b) => b.daysLate - a.daysLate);
    const top = late[0];
    if (top) needs.push({ kind: 'late_payment', operation: top.operation, lineKind: top.kind, periodStart: top.periodStart, periodEnd: top.periodEnd, reference: top.job?.orderNumber ?? top.reference, missingCents: top.missingCents!, daysLate: top.daysLate, count: late.length, lineId: top.id });
    for (const { o, w } of focus.rep) {
      const d = w.lostMoney[0];
      if (d) needs.push({ ...ref(o), kind: 'lost_day', name: d.name, date: d.date, packages: d.t13 + d.t4, bonusCents: d.bonusCents, marginCents: d.marginCents, count: w.lostMoney.length, week: start });
    }
  }

  const perDay = Array.from({ length }, (_, i) => addDays(from, i)).map((date) => {
    const byOp: Record<string, number> = {};
    for (const o of reportOps) byOp[o.code] = hov.get(o.code)!.days.filter((x) => x.date === date).reduce((s, x) => s + x.t13 + x.t4, 0);
    for (const o of listOps) byOp[o.code] = listData.get(o.code)!.perDay.get(date) ?? 0;
    return { date, byOp, total: Object.values(byOp).reduce((s, n) => s + n, 0) };
  });
  // Profit of the clients whose numbers are complete (a client still without rates is named apart).
  const withProfit = opFigures.filter((o) => o.profitCents != null);
  const profit = !showMoney || !withProfit.length ? null : sum(withProfit, (o) => o.profitCents);
  const onlyReports = withProfit.every((o) => o.kind === 'report_code');
  const change = (a: number | null, b: number | null) => (a == null || b == null || b === 0 ? null : Math.round(((a - b) / Math.abs(b)) * 100));

  return {
    week: { start: from, end: to },
    mode,
    month,
    weeks: weekCount,
    days: length,
    showMoney,
    needs,
    ops: opFigures,
    figures: {
      packages: sum(opFigures, (o) => o.units),
      routeDays: sum(opFigures, (o) => o.routeDays),
      owedCents: sum(opFigures, (o) => o.driversCents),
      profitCents: profit,
      // Compared with last period only when both cover the same clients (the report clients).
      profitChangePct: showMoney && onlyReports ? change(profit, prevProfit) : null,
      revenueCents: showMoney && withProfit.length ? sum(withProfit, (o) => o.revenueCents) : null,
      bonusCents: sum(opFigures, (o) => o.bonusCents),
      paidCents: sum(opFigures, (o) => o.paidCents),
      drivers: new Set(worked.map((x) => x.driver)).size,
      profitOf: withProfit.map((o) => o.name),
    },
    perDay,
  };
}
