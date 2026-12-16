import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { read, run } from './fn';
import { approveRun, createPayment, deletePayment, listRuns, loadRun, markLinePaid, markRunPaid, PAY_METHODS, reopenRun, setIncludesEarlier, unmarkLinePaid } from './payroll';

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

const method = z.enum(PAY_METHODS);
const reference = z.string().max(120).nullable().optional();
const who = { driverId: z.string().uuid().nullable().optional(), contractorId: z.string().uuid().nullable().optional() };

/** "Mark all as paid": everyone left on the payment, the same way (Dec 16 2026). */
export const markPaid = createServerFn({ method: 'POST' })
  .validator(z.object({ runId, method: method.nullable().optional(), reference }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => (await markRunPaid(tx, actor, data.runId, new Date(), { method: data.method, reference: data.reference })).id));

/** One person of the payment is paid, with how (Dec 16 2026). */
export const markPersonPaid = createServerFn({ method: 'POST' })
  .validator(z.object({ runId, method, reference, ...who }))
  .handler(({ data }) => run('payroll.approve', (tx, actor) => markLinePaid(tx, actor, data)));

export const unmarkPersonPaid = createServerFn({ method: 'POST' })
  .validator(z.object({ runId, ...who }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => { await unmarkLinePaid(tx, actor, data); return true; }));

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

const uuid = z.string().uuid();
const opCode = z.string().regex(/^[a-z0-9_]{1,40}$/);

/** Approves the days and the payment of the dates in one step, from Payroll by driver (Dec 9 2026). */
export const approvePayment = createServerFn({ method: 'POST' })
  .validator(z.object({ operation: opCode, from: isoDate, to: isoDate, expectedCents: z.number().int(),
    deductions: z.array(z.object({ loanId: uuid, amountCents: z.number().int().min(0).max(100_000_00) })).max(200),
    items: z.array(z.object({ date: isoDate, payeeId: uuid })).max(5000).optional() }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => {
    const { approvePayDates } = await import('./pay-dates');
    return approvePayDates(tx, actor, data);
  }));

/** "Edit this payment": reopens it and takes back its days' approval, while it isn't marked paid. */
export const editApprovedPayment = createServerFn({ method: 'POST' })
  .validator(z.object({ runId }))
  .handler(({ data }) => run('payroll.reopen', async (tx, actor) => {
    const { editPayment } = await import('./pay-dates');
    return editPayment(tx, actor, data.runId);
  }));

/** A bonus on one person's day, any client. */
export const saveDayBonus = createServerFn({ method: 'POST' })
  .validator(z.object({ operation: opCode, date: isoDate, driverId: uuid.optional(), contractorId: uuid.optional(), bonusCents: z.number().int().min(0).max(5_000_00), reason: z.string().max(200).nullable().optional() }))
  .handler(({ data }) => run('payroll.approve', async (tx, actor) => {
    const { setDayBonus } = await import('./pay-dates');
    return setDayBonus(tx, actor, data);
  }));

/** Everything an approved payment paid, person by person (Dec 16 2026): the payment page's detail and the receipts. */
export const getPaymentStatement = createServerFn({ method: 'GET' })
  .validator(z.object({ runId }))
  .handler(({ data }) => read('payroll.view', async (tx, actor) => {
    const { paymentStatement } = await import('./payment-statement');
    return paymentStatement(tx, actor, data.runId);
  }));
