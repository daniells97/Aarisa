import { and, eq, gte, inArray, isNotNull, lte, notInArray } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { executionView } from '~/db/schema';
import { addDays, weekStart } from '~/domain/dates';
import { can } from '~/domain/permissions';
import { assertCan, type Actor } from './actor';
import { latestHovershipWeek, loadHovershipWeek } from './hovership';
import { listOperations } from './ops';
import { listRuns } from './payroll';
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
  | (OpRef & { kind: 'run_blocked'; runId: string; start: string; end: string; reason: string })
  | (OpRef & { kind: 'missing_rates'; count: number; week: string })
  | (OpRef & { kind: 'lost_day'; name: string; date: string; packages: number; bonusCents: number; marginCents: number; count: number; week: string });

/** One client on the overview, whatever kind it is (client request, Dec 4 2026: a client added later shows here too). */
export type OverviewOp = {
  code: string; name: string; op?: string;
  kind: 'daily_list' | 'report_code';
  payCycle: string; termsDays: number; settlementKind: string;
  units: number; routeDays: number;
  revenueCents: number | null; driversCents: number | null; profitCents: number | null;
  /** Bonuses inside what drivers get; paid = the part of it in runs already marked paid; drivers = people who worked. */
  bonusCents: number | null; paidCents: number; drivers: number;
  open: number; ratesMissing: boolean; hasData: boolean;
};

/** Mondays of the weeks that start in a month ("2026-11" → Nov 2, 9, 16, 23, 30). */
export function weeksStartingIn(month: string) {
  const first = `${month}-01`;
  const dow = new Date(`${first}T12:00:00Z`).getUTCDay();
  let monday = addDays(first, (8 - dow) % 7);
  const out: string[] = [];
  while (monday.startsWith(month)) { out.push(monday); monday = addDays(monday, 7); }
  return out;
}

const previousMonth = (month: string) => addDays(`${month}-01`, -1).slice(0, 7);

export type OverviewPeriod = { week?: string; month?: string };

/** Clients in the order of the daily tabs: the first daily-list one, the first report one, then the rest as added. */
export function overviewOrder<T extends { code: string; driverSource: string }>(ops: T[]) {
  const firstList = ops.find((o) => o.driverSource === 'daily_list')?.code;
  const firstReport = ops.find((o) => o.driverSource === 'report_code')?.code;
  const rank = (o: T) => (o.code === firstList ? 0 : o.code === firstReport ? 1 : 2);
  return ops.map((o, i) => ({ o, i })).sort((a, b) => rank(a.o) - rank(b.o) || a.i - b.i)
    .map(({ o }) => ({ ...o, op: o.code === firstList || o.code === firstReport ? undefined : o.code }));
}

/**
 * Overview for one week, or for a month as the weeks that start in it (each week is whole, so pay and
 * profit come from the same weekly figures; the range shown says which days that covers). Every active
 * client is on it: clients whose report names the driver like Hovership, and clients with a daily list
 * like T-Force.
 */
export async function loadOverview(tx: Tx, actor: Actor, today: string, period: OverviewPeriod = {}) {
  assertCan(actor, 'payroll.view');
  const showMoney = can(actor.role, 'money.view');
  const ops = overviewOrder(await listOperations(tx));
  const reportOps = ops.filter((o) => o.driverSource === 'report_code');
  const listOps = ops.filter((o) => o.driverSource === 'daily_list');
  const latest = reportOps[0] ? await latestHovershipWeek(tx, today, reportOps[0].code) : weekStart(today);
  const month = period.month && weeksStartingIn(period.month).length ? period.month : null;
  const starts = month ? weeksStartingIn(month) : [period.week ?? latest];
  const runs = await listRuns(tx, actor);

  const weekOf = async (start: string) => {
    const rep = [];
    for (const o of reportOps) rep.push({ o, w: await loadHovershipWeek(tx, actor, start, o.code) });
    const list = [];
    for (const o of listOps) {
      const w = await loadTforceWeek(tx, actor, start, o.code);
      const run = runs.runs.find((r) => r.operation === o.code && r.period.start <= start && r.period.end >= start);
      const ratesMissing = !!run?.blockers.some((b) => b.kind === 'missing_rates');
      // A weekly run is this week; a longer one is counted once, in the week it starts.
      const pay = run && !ratesMissing && run.period.start === start ? run.payCents : 0;
      list.push({ o, w, run, ratesMissing, pay });
    }
    return { start, rep, list };
  };
  const weeks: Awaited<ReturnType<typeof weekOf>>[] = [];
  for (const st of starts) weeks.push(await weekOf(st));
  const prevStarts = month ? weeksStartingIn(previousMonth(month)) : [addDays(starts[0]!, -7)];
  let prevProfit: number | null = reportOps.length ? 0 : null;
  for (const st of prevStarts) for (const o of reportOps) {
    const p = (await loadHovershipWeek(tx, actor, st, o.code)).totals.operationProfitCents;
    prevProfit = p == null || prevProfit == null ? null : prevProfit + p;
  }
  const sum = <T,>(xs: T[], f: (x: T) => number | null | undefined) => xs.reduce((s, x) => s + (f(x) ?? 0), 0);
  const repOf = (code: string) => weeks.map((w) => w.rep.find((r) => r.o.code === code)!);
  const listOf = (code: string) => weeks.map((w) => w.list.find((r) => r.o.code === code)!);

  // People who worked in the period: everyone on a day's list or report who wasn't marked as not working.
  const range = { from: starts[0]!, to: addDays(starts[starts.length - 1]!, 6) };
  const worked = await tx.selectDistinct({ op: executionView.operationId, driver: executionView.payeeDriverId }).from(executionView)
    .where(and(inArray(executionView.operationId, ops.map((o) => o.id)), gte(executionView.date, range.from), lte(executionView.date, range.to),
      isNotNull(executionView.payeeDriverId), notInArray(executionView.status, ['off', 'no_driver'])));
  const peopleOf = async (code: string) => new Set(worked.filter((x) => x.op === ops.find((o) => o.code === code)!.id).map((x) => x.driver!));

  const opFigures: OverviewOp[] = await Promise.all(ops.map(async (o) => {
    const base = { code: o.code, name: o.name, op: o.op, payCycle: o.payCycle, termsDays: o.paymentTermsDays, settlementKind: o.weeklySettlementKind };
    if (o.driverSource === 'report_code') {
      const ws = repOf(o.code).map((r) => r.w);
      const profit = ws.some((w) => w.totals.operationProfitCents == null) ? null : sum(ws, (w) => w.totals.operationProfitCents);
      return {
        ...base, kind: 'report_code' as const,
        units: sum(ws, (w) => (w.totals.t13 ?? 0) + (w.totals.t4 ?? 0)),
        routeDays: sum(ws, (w) => w.totals.rows),
        revenueCents: showMoney ? sum(ws, (w) => (w.totals.revenueCents ?? 0) + (w.totals.stemCents ?? 0)) : null,
        driversCents: sum(ws, (w) => w.totals.driverPayCents),
        profitCents: showMoney ? profit : null,
        bonusCents: sum(ws, (w) => w.totals.bonusCents),
        // A week's pay counts as paid when the run that holds it is marked paid.
        paidCents: weeks.reduce((s, wk, i) => s + (runs.runs.some((r) => r.operation === o.code && r.status === 'paid' && r.period.start <= wk.start && r.period.end >= wk.start) ? ws[i]!.totals.driverPayCents ?? 0 : 0), 0),
        drivers: (await peopleOf(o.code)).size,
        open: 0, ratesMissing: ws.some((w) => w.missingRates > 0), hasData: ws.some((w) => w.drivers.length > 0),
      };
    }
    const ls = listOf(o.code);
    const pay = sum(ls, (l) => l.pay);
    // Revenue, bonuses and profit come from the run (counted in the week it starts), once its rates are in.
    const counted = ls.filter((l) => l.pay && l.run);
    const known = counted.length > 0;
    return {
      ...base, kind: 'daily_list' as const,
      units: sum(ls, (l) => l.w.summary.pieces),
      routeDays: sum(ls, (l) => l.w.summary.routeDays),
      revenueCents: showMoney && known ? sum(counted, (l) => l.run!.revenueCents) : null,
      driversCents: pay || null,
      profitCents: showMoney && known ? sum(counted, (l) => l.run!.profitCents) : null,
      bonusCents: known ? sum(counted, (l) => l.run!.bonusCents) : null,
      paidCents: sum(counted, (l) => (l.run!.status === 'paid' ? l.pay : 0)),
      drivers: (await peopleOf(o.code)).size,
      open: sum(ls, (l) => l.w.summary.open), ratesMissing: ls.some((l) => l.ratesMissing), hasData: ls.some((l) => l.w.summary.routeDays > 0),
    };
  }));

  // The week the "needs" are about: the one shown, or for a month the latest week in it.
  const focus = weeks[weeks.length - 1]!;
  const start = focus.start;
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
  for (const o of ops) {
    const run = runs.runs.find((r) => r.operation === o.code && r.period.start <= start && r.period.end >= start);
    if (!run) continue;
    if ((run.status === 'ready' || run.status === 'reopened') && can(actor.role, 'payroll.approve')) {
      needs.push({ ...ref(o), kind: 'run_ready', runId: run.runId, start: run.period.start, end: run.period.end, payCents: run.payCents });
      continue;
    }
    // A blocker already listed above (open exceptions, or a report client's missing rates) isn't said twice.
    const b = run.status === 'draft' ? run.blockers.find((x) => x.kind !== 'open_exceptions' && !(x.kind === 'missing_rates' && o.driverSource === 'report_code')) : undefined;
    if (b && b.kind !== 'no_work') needs.push({ ...ref(o), kind: 'run_blocked', runId: run.runId, start: run.period.start, end: run.period.end, reason: b.kind === 'missing_report' ? `missing_report:${b.weeks.join(',')}` : b.kind === 'missing_rates' ? `missing_rates:${b.count}` : b.kind });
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

  const perDay = weeks.flatMap((w) => Array.from({ length: 7 }, (_, i) => addDays(w.start, i)).map((date) => {
    const byOp: Record<string, number> = {};
    for (const { o, w: hw } of w.rep) byOp[o.code] = hw.drivers.flatMap((d) => d.days).filter((x) => x.date === date).reduce((s, x) => s + x.t13 + x.t4, 0);
    for (const { o, w: tw } of w.list) byOp[o.code] = tw.days.includes(date) ? tw.dailyTotals[tw.days.indexOf(date)] ?? 0 : 0;
    return { date, byOp, total: Object.values(byOp).reduce((s, n) => s + n, 0) };
  }));
  // Profit of the clients whose numbers are complete (a client still without rates is named apart).
  const withProfit = opFigures.filter((o) => o.profitCents != null);
  const profit = !showMoney || !withProfit.length ? null : sum(withProfit, (o) => o.profitCents);
  const onlyReports = withProfit.every((o) => o.kind === 'report_code');
  const change = (a: number | null, b: number | null) => (a == null || b == null || b === 0 ? null : Math.round(((a - b) / Math.abs(b)) * 100));

  return {
    week: { start: weeks[0]!.start, end: addDays(weeks[weeks.length - 1]!.start, 6) },
    month,
    weeks: starts.length,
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
