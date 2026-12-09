import { describe, expect, it } from 'vitest';
import { HOVERSHIP_CSV, actorAs, clearHovership, withRollback, payDates } from '../../tests/helpers/db';
import { approveDays } from './approvals';
import { deletePayment } from './payroll';
import { users } from '~/db/schema';
import { operations } from '~/db/schema';
import { importHovership } from './hovership';
import { getOperation } from './ops';
import { loadOverview, weeksStartingIn } from './overview';

describe('overview (server)', () => {
  it('shows the June 15 week with Hovership figures and what needs the owner', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, actorAs('owner'), { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const [u] = await tx.insert(users).values({ zitadelSub: 'test:ov-owner', name: 'Owner O', email: 'ov@test', role: 'owner' }).returning();
      const owner = actorAs('owner', u!.id);
      const hsNeeds = async () => (await loadOverview(tx, owner, '2026-06-22', { week: '2026-06-15' })).needs
        .filter((n) => 'operation' in n && n.operation === 'hovership' && n.kind !== 'late_payment').map((n) => n.kind);
      expect(await hsNeeds()).toEqual(['lost_day']);
      // Approved days waiting to be paid, then a payment ready to approve.
      await approveDays(tx, owner, { operation: 'hovership', from: '2026-06-15', to: '2026-06-21' });
      expect(await hsNeeds()).toEqual(['to_pay', 'lost_day']);
      const runId = await payDates(tx, owner, 'hovership', '2026-06-15', '2026-06-21');
      expect(await hsNeeds()).toEqual(['run_ready', 'lost_day']);
      await deletePayment(tx, owner, runId);
      const o = await loadOverview(tx, owner, '2026-06-22', { week: '2026-06-15' });
      const hov = o.ops.find((x) => x.code === 'hovership')!;
      expect(hov).toMatchObject({ units: 2_553, routeDays: 51, profitCents: 1_222_50, revenueCents: 7_792_00 + 775_00 });
      expect(o.figures.profitCents).toBe(1_222_50);
      expect(o.perDay.reduce((s, d) => s + (d.byOp.hovership ?? 0), 0)).toBe(2_553);
      expect(o.ops.find((x) => x.code === 'tforce')!.units).toBe(4_910); // seeded T-Force report for the same week
      expect(o.figures.packages).toBe(2_553 + 4_910);
    }));

  it('gives dispatchers no profit, revenue or lost-money items', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, actorAs('owner'), { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const o = await loadOverview(tx, actorAs('dispatcher'), '2026-06-22', { week: '2026-06-15' });
      const hov = o.ops.find((x) => x.code === 'hovership')!;
      expect([o.figures.profitCents, o.figures.profitChangePct, hov.revenueCents, hov.profitCents]).toEqual([null, null, null, null]);
      expect(o.needs.some((n) => n.kind === 'lost_day' || n.kind === 'run_ready')).toBe(false);
    }));
});

describe('overview with a client added later', () => {
  it('lists every active client, in the order of the daily tabs, with its own pieces and needs', () =>
    withRollback(async (tx) => {
      const owner = actorAs('owner');
      const tf = await getOperation(tx, 'tforce');
      const [op] = await tx.insert(operations).values({ clientId: tf.clientId, code: 'metrics_t', name: 'METRICS', driverSource: 'daily_list', payCycle: 'weekly', cycleAnchor: '2026-06-01', paymentTermsDays: 15 }).returning();
      const o = await loadOverview(tx, owner, '2026-06-22', { week: '2026-06-15' });
      expect(o.ops.map((x) => x.code)).toEqual(['tforce', 'hovership', 'metrics_t']);
      expect(o.ops[2]).toMatchObject({ name: 'METRICS', kind: 'daily_list', op: 'metrics_t', termsDays: 15, units: 0 });
      expect(o.perDay.every((d) => d.byOp.metrics_t === 0)).toBe(true);
      expect(o.needs.every((n) => n.kind === 'late_payment' || ['tforce', 'hovership'].includes(n.operation))).toBe(true);
      expect(op!.id).toBeTruthy();
    }));
});

describe('overview late payments', () => {
  it('money roles see the latest late payment; dispatchers do not', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, actorAs('owner'), { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const o = await loadOverview(tx, actorAs('finance'), '2026-07-01', { week: '2026-06-15' });
      expect(o.needs.find((n) => n.kind === 'late_payment')).toMatchObject({ operation: 'hovership', periodStart: '2026-06-01', daysLate: 3 });
      const d = await loadOverview(tx, actorAs('dispatcher'), '2026-07-01', { week: '2026-06-15' });
      expect(d.needs.some((n) => n.kind === 'late_payment')).toBe(false);
    }));
});

describe('overview by month', () => {
  it('a month is the weeks that start in it', () => {
    expect(weeksStartingIn('2026-11')).toEqual(['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30']);
    expect(weeksStartingIn('2026-06')).toEqual(['2026-06-01', '2026-06-08', '2026-06-15', '2026-06-22', '2026-06-29']);
  });

  it('June adds up its weeks: the sample week is part of it', () =>
    withRollback(async (tx) => {
      const week = await loadOverview(tx, actorAs('owner'), '2026-07-01', { week: '2026-06-15' });
      const month = await loadOverview(tx, actorAs('owner'), '2026-07-01', { month: '2026-06' });
      expect(month).toMatchObject({ month: '2026-06', weeks: 5, week: { start: '2026-06-01', end: '2026-07-05' } });
      expect(month.perDay).toHaveLength(35);
      expect(month.figures.packages).toBeGreaterThanOrEqual(week.figures.packages);
      expect(month.figures.routeDays).toBeGreaterThanOrEqual(week.figures.routeDays);
    }));

  it('a date range covers exactly its days and compares with the same number of days before', () =>
    withRollback(async (tx) => {
      const week = await loadOverview(tx, actorAs('owner'), '2026-07-01', { week: '2026-06-15' });
      const same = await loadOverview(tx, actorAs('owner'), '2026-07-01', { from: '2026-06-15', to: '2026-06-21' });
      expect(same).toMatchObject({ mode: 'range', days: 7, week: { start: '2026-06-15', end: '2026-06-21' } });
      expect(same.figures).toMatchObject({ packages: week.figures.packages, routeDays: week.figures.routeDays, profitCents: week.figures.profitCents });
      // Part of the week: three days, fewer packages, and three bars.
      const part = await loadOverview(tx, actorAs('owner'), '2026-07-01', { from: '2026-06-15', to: '2026-06-17' });
      expect(part.perDay.map((d) => d.date)).toEqual(['2026-06-15', '2026-06-16', '2026-06-17']);
      expect(part.figures.packages).toBe(part.perDay.reduce((s, d) => s + d.total, 0));
      expect(part.figures.packages).toBeLessThan(week.figures.packages);
      // A range over a year is cut to a year.
      const long = await loadOverview(tx, actorAs('owner'), '2026-07-01', { from: '2025-01-01', to: '2026-06-30' });
      expect(long.days).toBe(366);
    }));
});
