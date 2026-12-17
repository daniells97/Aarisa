import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { approvedDays, auditLog, users, workView } from '~/db/schema';
import { HOVERSHIP_CSV, actorAs, clearHovership, withRollback, driverWithCode, payDates } from '../../tests/helpers/db';
import { ForbiddenError } from './actor';
import { approveDays, unapproveDays } from './approvals';
import { importHovership, loadHovershipWeek, setBonus } from './hovership';
import { addHovershipPerson } from './hovership-day';
import { approveRun, createPayment, deletePayment, exportRun, listRuns, loadRun, markRunPaid, reopenRun, setIncludesEarlier } from './payroll';

const HS = 'hovership';

async function setup(tx: Parameters<Parameters<typeof withRollback>[0]>[0]) {
  await clearHovership(tx);
  const [u] = await tx.insert(users).values({ zitadelSub: 'test:payroll-owner', name: 'Owner T', email: 'po@test', role: 'owner' }).returning();
  const owner = actorAs('owner', u!.id);
  await importHovership(tx, owner, { fileName: 'f.csv', text: HOVERSHIP_CSV });
  return owner;
}

/** June 8 to 21 (spec §9), approved and ready to pay. */
const june = (tx: Parameters<typeof payDates>[0], owner: Parameters<typeof payDates>[1]) => payDates(tx, owner, HS, '2026-06-08', '2026-06-21');

describe('payments: pay what is approved (server)', () => {
  it('a payment for June 8 to 21 pays the approved days with spec §9 totals', () =>
    withRollback(async (tx) => {
      const owner = await setup(tx);
      const runId = await june(tx, owner);
      const run = await loadRun(tx, owner, runId);
      expect(run.status).toBe('ready');
      expect(run.period).toEqual({ start: '2026-06-08', end: '2026-06-21' });
      expect(run.paidDays).toEqual({ count: 14, first: '2026-06-08', last: '2026-06-21' });
      expect(run.totals).toMatchObject({ drivers: 20, routeDays: 90, packages: 4_626, stops: 43, bonusCents: 1_684_75, payCents: 13_389_00, otherRevenueCents: 1_495_00, profitCents: 2_313_00 });
      const list = await listRuns(tx, owner);
      expect(list.runs.filter((r) => r.operation === HS).map((r) => r.runId)).toEqual([runId]);
      expect(list.operations.find((o) => o.code === HS)).toMatchObject({ openRunId: runId, unpaid: { count: 14 } });
      // One payment in progress per client.
      await expect(createPayment(tx, owner, { operation: HS, from: '2026-06-22', to: '2026-06-28', includesEarlier: false })).rejects.toMatchObject({ code: 'payment_open' });
    }));

  it('only the owner approves, with the exact amount shown; approval locks the days and no day is paid twice', () =>
    withRollback(async (tx) => {
      const owner = await setup(tx);
      const runId = await june(tx, owner);
      for (const role of ['dispatcher', 'finance', 'viewer'] as const) {
        await expect(approveRun(tx, actorAs(role), runId, 13_389_00)).rejects.toBeInstanceOf(ForbiddenError);
        await expect(createPayment(tx, actorAs(role), { operation: HS, from: '2026-06-08', to: '2026-06-14', includesEarlier: false })).rejects.toBeInstanceOf(ForbiddenError);
      }
      await expect(approveRun(tx, owner, runId, 13_000_00)).rejects.toMatchObject({ code: 'total_changed' });
      const now = new Date('2026-06-22T17:00:00Z');
      await approveRun(tx, owner, runId, 13_389_00, now);

      const run = await loadRun(tx, owner, runId, now);
      expect(run).toMatchObject({ status: 'approved', canReopen: true, canMarkPaid: true });
      expect(run.lines).toHaveLength(20);
      // rates are snapshotted on every work record, and every day is paid by this payment
      const recs = await tx.select().from(workView).where(and(eq(workView.date, '2026-06-15'), eq(workView.tierCode, 'T4')));
      expect(recs.every((r) => r.driverRateCents === 175 && r.clientRateCents === 200 && r.payrollRunId)).toBe(true);
      const days = await tx.select().from(approvedDays).where(eq(approvedDays.payrollRunId, recs[0]!.payrollRunId!));
      expect(days).toHaveLength(14);
      // locked: bonuses can't change, the approval can't be taken back, and a second approval is refused
      const robert = await driverWithCode(tx, 'DUB061');
      await expect(setBonus(tx, owner, { driverId: robert!.id, date: '2026-06-15', bonusCents: 1 })).rejects.toMatchObject({ code: 'period_locked' });
      await expect(unapproveDays(tx, owner, { operation: HS, from: '2026-06-15', to: '2026-06-15' })).rejects.toMatchObject({ code: 'period_locked' });
      await expect(approveRun(tx, owner, runId, 13_389_00, now)).rejects.toMatchObject({ code: 'already_approved' });
      // Another payment over the same dates pays nothing: those days are paid.
      const again = await createPayment(tx, owner, { operation: HS, from: '2026-06-15', to: '2026-06-21', includesEarlier: true });
      const other = await loadRun(tx, owner, again.runId);
      expect(other.paidDays.count).toBe(0);
      expect(other.payment!.paidElsewhere).toHaveLength(7);
      expect(other.blockers).toEqual([{ kind: 'no_work' }]);
      const trail = await tx.select().from(auditLog).where(and(eq(auditLog.tableName, 'payroll_runs'), eq(auditLog.action, 'approve')));
      expect(trail.some((a) => a.userId === owner.userId)).toBe(true);
    }));

  it('pays only approved days; approved days from before go in when the owner says so', () =>
    withRollback(async (tx) => {
      const owner = await setup(tx);
      await approveDays(tx, owner, { operation: HS, from: '2026-06-08', to: '2026-06-14' });
      // A payment for the second week leaves the first out unless asked…
      const runId = await payDates(tx, owner, HS, '2026-06-15', '2026-06-21');
      const second = await loadRun(tx, owner, runId);
      expect(second.paidDays).toEqual({ count: 7, first: '2026-06-15', last: '2026-06-21' });
      expect(second.payment!.earlier).toEqual({ count: 7, first: '2026-06-08', last: '2026-06-14' });
      // …and with the earlier days it is the whole two weeks.
      await setIncludesEarlier(tx, owner, runId, true);
      const both = await loadRun(tx, owner, runId);
      expect(both.paidDays).toEqual({ count: 14, first: '2026-06-08', last: '2026-06-21' });
      expect(both.totals.payCents).toBe(13_389_00);
      expect(both.payment!.earlier).toBeNull();
      // The two halves paid apart add up to the same.
      await deletePayment(tx, owner, runId);
      const first = await createPayment(tx, owner, { operation: HS, from: '2026-06-08', to: '2026-06-14', includesEarlier: false });
      expect(second.totals.payCents + (await loadRun(tx, owner, first.runId)).totals.payCents).toBe(13_389_00);
    }));

  it('days not approved are left out and named', () =>
    withRollback(async (tx) => {
      const owner = await setup(tx);
      await approveDays(tx, owner, { operation: HS, from: '2026-06-08', to: '2026-06-12' });
      const { runId } = await createPayment(tx, owner, { operation: HS, from: '2026-06-08', to: '2026-06-14', includesEarlier: false });
      const run = await loadRun(tx, owner, runId);
      expect(run.paidDays.count).toBe(5);
      expect(run.payment!.notApproved).toEqual(['2026-06-13', '2026-06-14']);
      // A day someone worked without the client's report can't be approved, so a payment can't take it; days nobody
      // worked don't need a report (Dec 16 2026).
      const d = await driverWithCode(tx, 'DUB061');
      await addHovershipPerson(tx, owner, { driverId: d.id, date: '2026-07-14' });
      await expect(approveDays(tx, owner, { operation: HS, from: '2026-07-13', to: '2026-07-19' })).rejects.toMatchObject({ code: 'missing_report' });
      expect(await approveDays(tx, owner, { operation: HS, from: '2026-07-20', to: '2026-07-26' })).toEqual({ approved: 7 });
    }));

  it('reopen is owner only, any time while not marked paid (Dec 9 2026), audited; its days can be fixed and paid again', () =>
    withRollback(async (tx) => {
      const owner = await setup(tx);
      const runId = await june(tx, owner);
      const approvedAt = new Date('2026-06-22T17:00:00Z');
      await approveRun(tx, owner, runId, 13_389_00, approvedAt);
      await expect(reopenRun(tx, actorAs('finance'), runId, approvedAt)).rejects.toBeInstanceOf(ForbiddenError);
      // A month later it still reopens: only "paid" closes it.
      await reopenRun(tx, owner, runId, new Date('2026-07-22T17:00:00Z'));
      // The days aren't paid now: the owner takes the approval back, fixes a bonus and approves again.
      await unapproveDays(tx, owner, { operation: HS, from: '2026-06-15', to: '2026-06-15' });
      const robert = await driverWithCode(tx, 'DUB061');
      const week = await loadHovershipWeek(tx, owner, '2026-06-15');
      const day = week.drivers.find((d) => d.driverId === robert!.id)!.days.find((d) => d.date === '2026-06-15')!;
      await setBonus(tx, owner, { driverId: robert!.id, date: '2026-06-15', bonusCents: day.bonusCents + 10_00 });
      expect((await loadRun(tx, owner, runId)).payment!.notApproved).toEqual(['2026-06-15']);
      await approveDays(tx, owner, { operation: HS, from: '2026-06-15', to: '2026-06-15' });
      const reopened = await loadRun(tx, owner, runId);
      expect(reopened.status).toBe('reopened');
      expect(reopened.totals.payCents).toBe(13_399_00);
      await approveRun(tx, owner, runId, 13_399_00);
      expect((await loadRun(tx, owner, runId)).status).toBe('approved');
      await markRunPaid(tx, owner, runId);
      await expect(reopenRun(tx, owner, runId)).rejects.toMatchObject({ code: 'not_approved' });
      const reopens = await tx.select().from(auditLog).where(eq(auditLog.action, 'reopen'));
      expect(reopens.length).toBeGreaterThan(0);
    }));

  it('a payment not approved can be deleted; its days stay approved', () =>
    withRollback(async (tx) => {
      const owner = await setup(tx);
      const runId = await june(tx, owner);
      await expect(deletePayment(tx, actorAs('finance'), runId)).rejects.toBeInstanceOf(ForbiddenError);
      await deletePayment(tx, owner, runId);
      await expect(loadRun(tx, owner, runId)).rejects.toMatchObject({ code: 'not_found' });
      const list = await listRuns(tx, owner);
      expect(list.operations.find((o) => o.code === HS)).toMatchObject({ openRunId: null, unpaid: { count: 14 } });
      const trail = await tx.select().from(auditLog).where(and(eq(auditLog.tableName, 'pay_periods'), eq(auditLog.action, 'delete')));
      expect(trail.length).toBeGreaterThan(0);
    }));

  it('hides profit from dispatchers and lets finance export the payroll file', () =>
    withRollback(async (tx) => {
      const owner = await setup(tx);
      const RUN = await june(tx, owner);
      const d = await loadRun(tx, actorAs('dispatcher'), RUN);
      expect(d.totals.payCents).toBe(13_389_00);
      expect([d.totals.profitCents, d.totals.revenueCents]).toEqual([null, null]);
      expect(d.lines.every((l) => l.marginCents === null)).toBe(true);
      await expect(exportRun(tx, actorAs('dispatcher'), RUN)).rejects.toBeInstanceOf(ForbiddenError);
      const draft = await exportRun(tx, actorAs('finance'), RUN);
      expect(draft.fileName).toBe('aarisa-hovership-payroll-2026-06-08-draft.csv');
      await approveRun(tx, owner, RUN, 13_389_00);
      const file = await exportRun(tx, actorAs('finance'), RUN);
      expect(file.fileName).toBe('aarisa-hovership-payroll-2026-06-08.csv');
      const rows = file.csv.trim().split('\r\n');
      expect(rows).toHaveLength(22); // header + 20 drivers + total
      expect(rows.at(-1)!.endsWith(',1684.75,13389.00')).toBe(true);
      await markRunPaid(tx, owner, RUN);
      expect((await loadRun(tx, owner, RUN)).status).toBe('paid');
    }));
});
