import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { read, run } from './fn';
import { driverProfiles } from './people';
import { todayLA } from '~/domain/dates';
import { approveRun, createSpecialRun, deleteSpecialRun, listRuns, loadRun, markRunPaid, reopenRun } from './payroll';

const runId = z.string().regex(/^[a-z0-9_]{1,40}-(\d{4}-\d{2}-\d{2}|x[0-9a-f-]{36})$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const getRuns = createServerFn({ method: 'GET' }).handler(() => read('payroll.view', (tx, actor) => listRuns(tx, actor)));

export const getRun = createServerFn({ method: 'GET' })
  .validator(z.object({ runId }))
  .handler(({ data }) => read('payroll.view', (tx, actor) => loadRun(tx, actor, data.runId)));

export const approve = createServerFn({ method: 'POST' })
  .validator(z.object({ runId, expectedPayCents: z.number().int() }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => (await approveRun(tx, actor, data.runId, data.expectedPayCents)).id));

export const reopen = createServerFn({ method: 'POST' })
  .validator(z.object({ runId }))
  .handler(({ data }) => run('payroll.reopen', async (tx, actor) => (await reopenRun(tx, actor, data.runId)).id));

export const markPaid = createServerFn({ method: 'POST' })
  .validator(z.object({ runId }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => (await markRunPaid(tx, actor, data.runId)).id));

export const createSpecial = createServerFn({ method: 'POST' })
  .validator(z.object({ operation: z.string().regex(/^[a-z0-9_]{1,40}$/), from: isoDate, to: isoDate, driverId: z.string().uuid().nullable().optional(), contractorId: z.string().uuid().nullable().optional(), reason: z.string().trim().min(3).max(300) }))
  .handler(({ data }) => run('payroll.approve', (tx, actor) => createSpecialRun(tx, actor, data)));

export const deleteSpecial = createServerFn({ method: 'POST' })
  .validator(z.object({ runId }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => { await deleteSpecialRun(tx, actor, data.runId); return true; }));

/** People who can get a special run of their own (a final settlement). */
export const getSpecialPeople = createServerFn({ method: 'GET' })
  .handler(() => read('payroll.approve', async (tx) => (await driverProfiles(tx, todayLA())).map((d) => ({ id: d.id, name: d.fullName })).sort((a, b) => a.name.localeCompare(b.name))));
