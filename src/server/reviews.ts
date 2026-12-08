import type { Tx } from '~/db/client';
import type { Actor } from './actor';
import { listOperations } from './ops';
import { overviewOrder } from './overview';
import { loadTforceWeek } from './tforce';
import { loadHovershipWeek } from './hovership';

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
