import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { read, run } from './fn';
import { claimCorrectedPieces, correctRecord, loadRecord, removeRecord, restoreRecord, undoCorrection } from './report-corrections';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const operation = z.string().regex(/^[a-z0-9_]{1,40}$/);
const executionId = z.string().uuid();
const note = z.string().max(500);

/** One record of a loaded report (T-Force: driver code and day; Hovership: driver and day). */
export const getReportRecord = createServerFn({ method: 'GET' })
  .validator(z.object({ operation, date: isoDate, route: z.string().max(40).optional(), driverId: z.string().uuid().optional() }))
  .handler(({ data }) => read('payroll.view', (tx, actor) => loadRecord(tx, actor, data)));

export const correctReportRecord = createServerFn({ method: 'POST' })
  .validator(z.object({ executionId, note, lines: z.array(z.object({ id: z.string().uuid(), pieces: z.number().int().min(0).max(100_000) })).min(1).max(20) }))
  .handler(({ data }) => run('reports.correct', (tx, actor) => correctRecord(tx, actor, data)));

export const undoReportCorrection = createServerFn({ method: 'POST' })
  .validator(z.object({ executionId }))
  .handler(({ data }) => run('reports.correct', (tx, actor) => undoCorrection(tx, actor, data)));

export const removeReportRecord = createServerFn({ method: 'POST' })
  .validator(z.object({ executionId, note }))
  .handler(({ data }) => run('reports.correct', (tx, actor) => removeRecord(tx, actor, data)));

export const restoreReportRecord = createServerFn({ method: 'POST' })
  .validator(z.object({ executionId }))
  .handler(({ data }) => run('reports.correct', (tx, actor) => restoreRecord(tx, actor, data)));

/** Claims to the client the pieces added by hand on a record (its report says what the client pays). */
export const claimCorrectedReportPieces = createServerFn({ method: 'POST' })
  .validator(z.object({ executionId }))
  .handler(({ data }) => run('reports.correct', (tx, actor) => claimCorrectedPieces(tx, actor, data)));
