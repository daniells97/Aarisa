import { driverInput } from './driver-input';
import { fromExcel } from './excel-upload';
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { todayLA } from '~/domain/dates';
import { db } from '~/db/client';
import { requireSignedIn } from './auth';
import { read, run } from './fn';
import { loadPending, loadReviewSummary } from './reviews';
import { approveDays, dayApprovalState, unapproveDays } from './approvals';
import { overviewOrder } from './overview';
import { listOperations } from './ops';
import { latestHovershipWeek } from './hovership';
import { markNotWrongCode, importTforce, latestTforceWeek, loadTforceWeek, resolveNoPiecesWeek, resolveTforceException } from './tforce';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const uuid = z.string().uuid();
// Any contract whose drivers come from the daily list; omitted = the first one (T-Force).
const operation = z.string().regex(/^[a-z0-9_]{1,40}$/).optional();

export const getDefaultTforceWeek = createServerFn({ method: 'GET' })
  .validator(z.object({ operation }).optional())
  .handler(async ({ data }) => {
    await requireSignedIn();
    return db().transaction((tx) => latestTforceWeek(tx, todayLA(), data?.operation));
  });

/** Reports and weekly check: what each client still needs this week (one line per client). */
export const getReviewSummary = createServerFn({ method: 'GET' })
  .validator(z.object({ start: isoDate }))
  .handler(({ data }) => read('payroll.view', (tx, actor) => loadReviewSummary(tx, actor, data.start)));

export const getReviewRangeSummary = createServerFn({ method: 'GET' })
  .validator(z.object({ from: isoDate, to: isoDate }))
  .handler(({ data }) => read('payroll.view', async (tx, actor) => {
    const { loadReviewRangeSummary } = await import('./reviews');
    return loadReviewRangeSummary(tx, actor, data.from, data.to);
  }));

/** Every open difference, of any week, optionally within dates and for one client. */
export const getPending = createServerFn({ method: 'GET' })
  .validator(z.object({ from: isoDate.optional(), to: isoDate.optional(), operation }))
  .handler(({ data }) => read('payroll.view', (tx, actor) => loadPending(tx, actor, data)));

/** Where Reports and weekly check opens: the first client's latest week with data. */
export const getDefaultReview = createServerFn({ method: 'GET' })
  .handler(async () => {
    await requireSignedIn();
    return db().transaction(async (tx) => {
      const [first] = overviewOrder(await listOperations(tx));
      if (!first) return null;
      const weekId = first.driverSource === 'daily_list' ? await latestTforceWeek(tx, todayLA(), first.code) : await latestHovershipWeek(tx, todayLA(), first.code);
      return { kind: first.driverSource, weekId, op: first.op };
    });
  });

export const getTforceWeek = createServerFn({ method: 'GET' })
  .validator(z.object({ start: isoDate, operation }))
  .handler(({ data }) => read('payroll.view', (tx, actor) => loadTforceWeek(tx, actor, data.start, data.operation)));

export const uploadTforceReport = createServerFn({ method: 'POST' })
  .validator(z.object({ fileName: z.string().max(200), text: z.string().max(7_000_000), columnOverride: z.record(uuid, z.string().max(100)).optional(), operation, xlsx: z.boolean().optional(), repeat: z.enum(['replace', 'new_only']).optional() }))
  .handler(({ data }) => run('reports.import', (tx, actor) => importTforce(tx, actor, fromExcel(data))));

export const notWrongCode = createServerFn({ method: 'POST' })
  .validator(z.object({ exceptionId: uuid }))
  .handler(({ data }) => run('exceptions.clear', (tx, actor) => markNotWrongCode(tx, actor, data.exceptionId)));

export const resolveException = createServerFn({ method: 'POST' })
  .validator(z.object({
    exceptionId: uuid,
    resolution: z.discriminatedUnion('action', [
      z.object({ action: z.literal('assign'), payee: z.union([z.object({ driverId: uuid }), z.object({ contractorId: uuid })]) }),
      z.object({ action: z.literal('not_ours'), note: z.string().max(300).nullable().optional() }),
      z.object({ action: z.literal('move'), toRouteId: uuid }),
      z.object({ action: z.literal('didnt_run') }),
      z.object({ action: z.literal('new_driver'), fullName: z.string().trim().min(2).max(80), driver: driverInput.optional() }),
      z.object({ action: z.literal('pay_as_reported') }),
      z.object({ action: z.literal('pay_other'), payQuantity: z.number().int().min(0).max(100_000) }),
      z.object({
        action: z.literal('ask_client'), claimQuantity: z.number().int().min(0).max(100_000), claimCents: z.number().int().min(1).max(100_000_000).nullable().optional(),
        payQuantity: z.number().int().min(0).max(100_000), note: z.string().max(300).nullable().optional(),
      }),
    ]),
  }))
  .handler(({ data }) => run('exceptions.clear', async (tx, actor) => (await resolveTforceException(tx, actor, data.exceptionId, data.resolution)).id));

export const resolveNoPieces = createServerFn({ method: 'POST' })
  .validator(z.object({ start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), operation }))
  .handler(({ data }) => run('exceptions.clear', (tx, actor) => resolveNoPiecesWeek(tx, actor, data.start, data.operation)));

const dayRange = z.object({ operation: z.string().regex(/^[a-z0-9_]{1,40}$/), from: isoDate, to: isoDate });

/** Approval state of any dates (approved, pending, what blocks approving). */
export const getDayApproval = createServerFn({ method: 'GET' })
  .validator(dayRange)
  .handler(({ data }) => read('payroll.view', (tx, actor) => dayApprovalState(tx, actor, data)));

export const approveDayRange = createServerFn({ method: 'POST' })
  .validator(dayRange)
  .handler(({ data }) => run('payroll.approve', (tx, actor) => approveDays(tx, actor, data)));

export const unapproveDayRange = createServerFn({ method: 'POST' })
  .validator(dayRange)
  .handler(({ data }) => run('payroll.approve', (tx, actor) => unapproveDays(tx, actor, data)));
