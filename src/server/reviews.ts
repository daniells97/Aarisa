import { and, asc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { exceptions } from '~/db/schema';
import { addDays, weekStart } from '~/domain/dates';
import type { Actor } from './actor';
import { listOperations } from './ops';
import { overviewOrder } from './overview';
import { loadTforceWeek } from './tforce';
import { loadHovershipWeek } from './hovership';
import { dayApprovalState } from './approvals';

export type ReviewState = 'waiting' | 'open' | 'ready' | 'locked';

/**
 * Reports and weekly check: one line per active client for the week (client request, Dec 8 2026), so the owner
 * sees what each one still needs without opening it. A client added later shows up here on its own.
 */
export async function loadReviewSummary(tx: Tx, actor: Actor, start: string) {
  const ops = overviewOrder(await listOperations(tx));
  const out: { code: string; name: string; op?: string; kind: 'daily_list' | 'report_code'; state: ReviewState; open: number }[] = [];
  for (const o of ops) {
    if (o.driverSource === 'daily_list') {
      const w = await loadTforceWeek(tx, actor, start, o.code);
      const has = w.summary.routeDays > 0;
      out.push({ code: o.code, name: o.name, op: o.op, kind: 'daily_list', open: w.summary.open, state: w.locked ? 'locked' : !has ? 'waiting' : w.summary.open ? 'open' : 'ready' });
    } else {
      const w = await loadHovershipWeek(tx, actor, start, o.code);
      const has = w.totals.rows > 0 || w.unknownCodes.length > 0;
      out.push({ code: o.code, name: o.name, op: o.op, kind: 'report_code', open: w.unknownCodes.length, state: w.locked ? 'locked' : !has ? 'waiting' : w.unknownCodes.length ? 'open' : 'ready' });
    }
  }
  return out;
}

/**
 * The same tabs for any dates (client request, Dec 9 2026: the range view keeps the week view's structure):
 * open differences in the dates, a missing report, everything approved, or ready.
 */
export async function loadReviewRangeSummary(tx: Tx, actor: Actor, from: string, to: string) {
  const ops = overviewOrder(await listOperations(tx));
  const out: { code: string; name: string; op?: string; kind: 'daily_list' | 'report_code'; state: ReviewState; open: number }[] = [];
  for (const o of ops) {
    const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(exceptions)
      .where(and(eq(exceptions.operationId, o.id), eq(exceptions.status, 'open'), gte(exceptions.date, from), lte(exceptions.date, to)));
    const a = await dayApprovalState(tx, actor, { operation: o.code, from, to });
    const open = n?.n ?? 0;
    const state: ReviewState = open ? 'open' : a.pending.length === 0 ? 'locked' : a.blockers.missingReport.length ? 'waiting' : 'ready';
    out.push({ code: o.code, name: o.name, op: o.op, kind: o.driverSource === 'daily_list' ? 'daily_list' : 'report_code', open, state });
  }
  return out;
}

const LIST_TYPES = ['no_driver', 'unknown_name', 'no_pieces', 'low_pieces', 'unconfirmed'] as const;

/**
 * Open differences of every client and week, optionally within dates (client request, Dec 9 2026: review by day,
 * by month or any period; approving stays per week / pay period). Daily-list clients bring their week's full data
 * so each difference is resolved right there; report clients bring their unknown driver codes with a link.
 */
export async function loadPending(tx: Tx, actor: Actor, range: { from?: string; to?: string; operation?: string }) {
  const ops = overviewOrder(await listOperations(tx)).filter((o) => !range.operation || o.code === range.operation);
  const rows = ops.length ? await tx.select({ operationId: exceptions.operationId, periodStart: exceptions.periodStart, date: exceptions.date, type: exceptions.type, details: exceptions.details })
    .from(exceptions).where(and(eq(exceptions.status, 'open'), inArray(exceptions.operationId, ops.map((o) => o.id)),
      range.from ? gte(exceptions.date, range.from) : undefined, range.to ? lte(exceptions.date, range.to) : undefined))
    .orderBy(asc(exceptions.date)) : [];
  const lists = [];
  const reports = [];
  // A chosen day or range (up to ~3 months) also brings the pieces grid of daily-list clients for those dates.
  const ranges = [];
  const days = range.from && range.to && range.to >= range.from ? Math.round((Date.parse(range.to) - Date.parse(range.from)) / 86_400_000) + 1 : 0;
  const cache = new Map<string, Awaited<ReturnType<typeof loadTforceWeek>>>();
  const weekOf = async (code: string, start: string) => {
    const k = `${code}|${start}`;
    if (!cache.has(k)) cache.set(k, await loadTforceWeek(tx, actor, start, code));
    return cache.get(k)!;
  };
  if (days > 0 && days <= 93) {
    for (const o of ops.filter((x) => x.driverSource === 'daily_list')) {
      const weeks = [];
      for (let w = weekStart(range.from!); w <= range.to!; w = addDays(w, 7)) weeks.push(await weekOf(o.code, w));
      ranges.push({ code: o.code, name: o.name, op: o.op, weeks });
    }
  }
  for (const o of ops) {
    const mine = rows.filter((r) => r.operationId === o.id);
    if (o.driverSource === 'daily_list') {
      for (const start of [...new Set(mine.filter((r) => (LIST_TYPES as readonly string[]).includes(r.type)).map((r) => weekStart(r.date)))].sort()) {
        lists.push({ code: o.code, name: o.name, op: o.op, start, week: await weekOf(o.code, start) });
      }
    } else {
      for (const r of mine.filter((x) => x.type === 'unknown_driver_code')) {
        const d = r.details as { code?: string; name?: string; rows?: unknown[] };
        reports.push({ code: o.code, name: o.name, op: o.op, start: weekStart(r.date), date: r.date, driverCode: d.code ?? '', driverName: d.name ?? '', days: d.rows?.length ?? 0 });
      }
    }
  }
  return { lists, reports, ranges, tooLong: days > 93, from: range.from ?? null, to: range.to ?? null };
}

/** Open differences per client in weeks before `start` (the Overview says so, not only the week shown). */
export async function olderOpen(tx: Tx, start: string) {
  const rows = await tx.select({ operationId: exceptions.operationId, n: sql<number>`count(*)::int` }).from(exceptions)
    .where(and(eq(exceptions.status, 'open'), lt(exceptions.date, start), inArray(exceptions.type, [...LIST_TYPES, 'unknown_driver_code'])))
    .groupBy(exceptions.operationId);
  return new Map(rows.map((r) => [r.operationId, r.n]));
}
