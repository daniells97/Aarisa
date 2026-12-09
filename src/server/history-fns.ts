import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { todayLA } from '~/domain/dates';
import { read } from './fn';
import { can } from '~/domain/permissions';
import { loadHistory } from './history';
import { personPay } from './payroll';
import { loadHistoryMoney } from './history-money';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const getHistory = createServerFn({ method: 'GET' })
  .validator(z.object({ from: isoDate, to: isoDate, operation: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(), driverId: z.string().uuid().optional(), routeId: z.string().uuid().optional() }))
  .handler(({ data }) => read('payroll.view', async (tx, actor) => ({
    ...(await loadHistory(tx, actor, data, todayLA())),
    // One person picked: what they earn in the period, for the roles that see money.
    pay: data.driverId && can(actor.role, 'money.view') ? await personPay(tx, actor, data.driverId, data.from, data.to) : null,
  })));

/** Payments to drivers and money from clients for the history's dates (money roles). */
export const getHistoryMoney = createServerFn({ method: 'GET' })
  .validator(z.object({ from: isoDate, to: isoDate, operation: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(), driverId: z.string().uuid().optional() }))
  .handler(({ data }) => read('money.view', (tx, actor) => loadHistoryMoney(tx, actor, data, todayLA())));
