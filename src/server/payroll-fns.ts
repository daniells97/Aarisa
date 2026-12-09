import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { read, run } from './fn';
import { approveRun, createPayment, deletePayment, listRuns, loadRun, markRunPaid, reopenRun, setIncludesEarlier } from './payroll';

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

/** A new payment: the dates to pay (a week, a day, any range) and whether earlier approved days go in. */
export const newPayment = createServerFn({ method: 'POST' })
  .validator(z.object({ operation: z.string().regex(/^[a-z0-9_]{1,40}$/), from: isoDate, to: isoDate, includesEarlier: z.boolean() }))
  .handler(({ data }) => run('payroll.approve', (tx, actor) => createPayment(tx, actor, data)));

export const setEarlier = createServerFn({ method: 'POST' })
  .validator(z.object({ runId, includesEarlier: z.boolean() }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => { await setIncludesEarlier(tx, actor, data.runId, data.includesEarlier); return true; }));

export const removePayment = createServerFn({ method: 'POST' })
  .validator(z.object({ runId }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => { await deletePayment(tx, actor, data.runId); return true; }));

/** Payroll by driver for any dates and one client or all (Dec 9 2026). */
export const getPayrollDetail = createServerFn({ method: 'GET' })
  .validator(z.object({ from: isoDate, to: isoDate, operation: z.string().regex(/^[a-z0-9_]{1,40}$/).optional() }))
  .handler(({ data }) => read('payroll.view', async (tx, actor) => {
    const { loadPayrollDetail, PAYROLL_DETAIL_MAX_DAYS } = await import('./payroll-detail');
    const { addDays } = await import('~/domain/dates');
    const to = data.to < data.from ? data.from : data.to;
    const from = addDays(to, -(PAYROLL_DETAIL_MAX_DAYS - 1)) > data.from ? addDays(to, -(PAYROLL_DETAIL_MAX_DAYS - 1)) : data.from;
    return loadPayrollDetail(tx, actor, { from, to, operation: data.operation });
  }));
