import { dayApprovalState } from './approvals';
import { addPersonToday, moveToCode } from './daily';
import { createDriver } from './people';
import { users } from '~/db/schema';
import { driverProfile } from './people';
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { routes, settlementLines, workView } from '~/db/schema';
import { TFORCE_CSV, actorAs, clearTforceReports, withRollback, driverNamed, contractorNamed } from '../../tests/helpers/db';
import { ForbiddenError } from './actor';
import { addDriverForRoute, setAssignment } from './daily';
import { importTforce, loadTforceWeek, recheckForDate, resolveTforceException } from './tforce';

// Uses the seeded routes and sample daily list for June 15 to 20 (pnpm db:seed).
const WEEK = '2026-06-14';
const owner = actorAs('owner');

async function imported(tx: Parameters<Parameters<typeof withRollback>[0]>[0]) {
  await clearTforceReports(tx);
  const out = await importTforce(tx, owner, { fileName: 'tforce_pieces_jun2026.csv', text: TFORCE_CSV });
  return { out, week: await loadTforceWeek(tx, owner, WEEK) };
}

describe('T-Force weekly check (server)', () => {
  it("keeps what T-Force says it pays (its Payment column) on each route-day, and shows the total only to who sees money", () =>
    withRollback(async (tx) => {
      await clearTforceReports(tx);
      const text = 'Paid Driver #,Order Date,Stop #,Payment,Pieces,Payment per Stop\n'
        + '9000A,6/15/2026,1,2.90,1,2.90\n9000A,6/15/2026,2,2.80,1,2.80\n9000A,6/15/2026,3,5.79,2,2.90\n9000B,6/15/2026,1,8.69,3,8.69\n';
      const out = await importTforce(tx, owner, { fileName: 'tforce_payment.csv', text });
      expect(out).toMatchObject({ status: 'done', rows: 2, pieces: 7, clientAmountCents: 2018 });
      const work = await tx.select({ route: routes.code, pieces: workView.pieces, amount: workView.reportedAmountCents })
        .from(workView).innerJoin(routes, eq(routes.id, workView.routeId)).where(eq(workView.date, '2026-06-15'));
      expect(work.sort((x, y) => x.route.localeCompare(y.route))).toEqual([
        { route: '9000A', pieces: 4, amount: 1149 }, { route: '9000B', pieces: 3, amount: 869 },
      ]);
    }));

  it('the June 15 to 20 report matches spec §9 and shows the three sample exceptions', () =>
    withRollback(async (tx) => {
      const { out, week } = await imported(tx);
      expect(out).toMatchObject({ status: 'done', rows: 74, pieces: 4910, weeks: [WEEK], newRoutes: [], openExceptions: 3 });
      expect(week.summary).toMatchObject({ pieces: 4910, routes: 19, routeDays: 74, matched: 71, contractorRouteDays: 10, contractorRoutes: ['9000R', '9000S'], open: 3 });
      expect(week.dailyTotals).toEqual([1112, 870, 774, 796, 740, 618]);
      expect(week.exceptions.filter((e) => e.status === 'open').map((e) => [e.type, e.route, e.date, e.pieces])).toEqual([
        ['unknown_name', '9000Z', '2026-06-18', 34],
        ['low_pieces', '9000W', '2026-06-18', 1],
        ['low_pieces', '9000Z', '2026-06-19', 1],
      ].sort((a, b) => String(a[2]).localeCompare(String(b[2])) || String(a[1]).localeCompare(String(b[1]))));
      const w = week.exceptions.find((e) => e.route === '9000W')!;
      expect(w).toMatchObject({ payee: 'Karandeep Kaur', low: 69, high: 95 });
      const zFri = week.exceptions.find((e) => e.route === '9000Z' && e.date === '2026-06-19')!;
      expect([zFri.dayBefore, zFri.dayAfter]).toEqual([34, 94]);
    }));

  it('clearing all three lets the week through; Ask T-Force creates a claim line', () =>
    withRollback(async (tx) => {
      const { week } = await imported(tx);
      const puma = await contractorNamed(tx, 'Puma');
      const open = week.exceptions.filter((e) => e.status === 'open');
      const unknown = open.find((e) => e.type === 'unknown_name')!;
      const [z] = await tx.select().from(routes).where(eq(routes.code, '9000Z'));
      const newGuy = await addDriverForRoute(tx, owner, { date: '2026-06-18', routeId: z!.id, fullName: 'New Puma driver', contractorId: puma!.id });
      await recheckForDate(tx, owner, '2026-06-18'); // fixing the daily list closes the exception
      let after = await loadTforceWeek(tx, owner, WEEK);
      expect(after.exceptions.find((e) => e.id === unknown.id)!.status).toBe('resolved');
      const [rec] = await tx.select().from(workView).where(and(eq(workView.routeId, z!.id), eq(workView.date, '2026-06-18')));
      expect(rec!.driverId).toBe(newGuy.id);

      const finance = actorAs('finance');
      await resolveTforceException(tx, finance, open.find((e) => e.route === '9000W')!.id, { action: 'pay_as_reported' });
      await resolveTforceException(tx, actorAs('dispatcher'), open.find((e) => e.route === '9000Z' && e.date === '2026-06-19')!.id, { action: 'ask_client', claimQuantity: 150, claimCents: 150 * 250, payQuantity: 1, note: 'one piece' });
      after = await loadTforceWeek(tx, owner, WEEK);
      expect(after.summary.open).toBe(0);
      const claims = await tx.select().from(settlementLines).where(eq(settlementLines.kind, 'claim_adjustment'));
      expect(claims.some((c) => c.reference?.startsWith('9000Z 2026-06-19') && c.status === 'claim_ready')).toBe(true);
    }));

  it('assigning a driver from the exception updates the daily list (finance may do it)', () =>
    withRollback(async (tx) => {
      const { week } = await imported(tx);
      const unknown = week.exceptions.find((e) => e.type === 'unknown_name')!;
      const marcus = await driverNamed(tx, 'Marcus Dub');
      const done = await resolveTforceException(tx, actorAs('finance'), unknown.id, { action: 'assign', payee: { driverId: marcus!.id } });
      expect(done.status).toBe('resolved');
      await expect(resolveTforceException(tx, owner, unknown.id, { action: 'not_ours' })).rejects.toMatchObject({ code: 'already_resolved' });
    }));

  it('a new driver from the exception gets the whole driver form; the list name stays as an alias', () =>
    withRollback(async (tx) => {
      const { week } = await imported(tx);
      const unknown = week.exceptions.find((e) => e.type === 'unknown_name')!;
      const raw = unknown.rawName!;
      const driver = { fullName: 'Juan Carlos Pérez', hovershipCode: null, contractorId: null, phone: '415-555-0101', aliases: [], active: true,
        worksTforce: true, worksHovership: false, email: 'jc@example.com', address: null, licenseNumber: 'D1234567', emergencyName: null, emergencyPhone: null };
      const done = await resolveTforceException(tx, owner, unknown.id, { action: 'new_driver', fullName: driver.fullName, driver });
      expect(done).toMatchObject({ status: 'resolved', resolution: 'assigned_driver' });
      expect((done.details as { newDriver?: string }).newDriver).toBe('Juan Carlos Pérez');
      const d = await driverNamed(tx, 'Juan Carlos Pérez');
      const p = await driverProfile(tx, d!.id, '2026-06-30');
      expect(p).toMatchObject({ setupComplete: true, phone: '+14155550101', licenseNumber: 'D1234567' });
      expect(p!.aliases).toContain(raw.toLowerCase());
    }));

  it('a corrected file replaces the days already loaded: the preview names the change, the check runs again', () =>
    withRollback(async (tx) => {
      const { week } = await imported(tx);
      const total = week.summary.pieces;
      const fixed = TFORCE_CSV.replace('2026-06-15,9000A,45', '2026-06-15,9000A,50');
      const preview = await importTforce(tx, owner, { fileName: 'fixed.csv', text: fixed });
      expect(preview).toMatchObject({ status: 'repeated', identical: false, counts: { changed: 1, added: 0, gone: 0 } });
      expect((preview as { changes: unknown[] }).changes).toEqual([{ date: '2026-06-15', code: '9000A', name: null, before: 45, after: 50 }]);
      const out = await importTforce(tx, owner, { fileName: 'fixed.csv', text: fixed, repeat: 'replace' });
      expect(out).toMatchObject({ status: expect.stringMatching(/done|partial/) });
      const after = await loadTforceWeek(tx, owner, WEEK);
      expect(after.summary.pieces).toBe(total + 5);
      expect(after.summary.open).toBe(week.summary.open);
    }));

  it('someone on the list without a driver code is named before approving, and gets a code from the review', () =>
    withRollback(async (tx) => {
      await imported(tx);
      const [u] = await tx.insert(users).values({ zitadelSub: 'test:nc-owner', name: 'Owner N', email: 'nc@test', role: 'owner' }).returning();
      const own = actorAs('owner', u!.id);
      const extra = await createDriver(tx, own, { fullName: 'Sin Codigo Uno', hovershipCode: null, contractorId: null, phone: null, aliases: [], active: true, setupComplete: true }, '2026-06-30');
      await addPersonToday(tx, own, { date: '2026-06-16', driverId: extra.id });
      const week = await loadTforceWeek(tx, own, WEEK);
      const row = week.noCode.find((p) => p.name === 'Sin Codigo Uno')!;
      expect(row).toMatchObject({ date: '2026-06-16' });
      const state = await dayApprovalState(tx, own, { operation: 'tforce', from: '2026-06-14', to: '2026-06-20' });
      expect(state.noCode.map((p) => p.name)).toContain('Sin Codigo Uno');
      await moveToCode(tx, own, { date: '2026-06-16', from: { executionId: row.executionId }, to: { newCode: '9000ZZ' } });
      expect((await loadTforceWeek(tx, own, WEEK)).noCode.some((p) => p.name === 'Sin Codigo Uno')).toBe(false);
    }));

  it('roles: viewers cannot resolve, dispatchers cannot import, wrong resolution is refused', () =>
    withRollback(async (tx) => {
      const { week } = await imported(tx);
      const low = week.exceptions.find((e) => e.type === 'low_pieces')!;
      await expect(resolveTforceException(tx, actorAs('viewer'), low.id, { action: 'pay_as_reported' })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(resolveTforceException(tx, owner, low.id, { action: 'not_ours' })).rejects.toMatchObject({ code: 'resolution_not_allowed' });
      await expect(importTforce(tx, actorAs('dispatcher'), { fileName: 'x.csv', text: TFORCE_CSV })).rejects.toBeInstanceOf(ForbiddenError);
      expect(await importTforce(tx, owner, { fileName: 'again.csv', text: TFORCE_CSV + '\n' })).toMatchObject({ status: 'repeated', identical: false, counts: { changed: 0, added: 0, gone: 0 } });
    }));

  it('a list entry without a report row is a no_pieces exception', () =>
    withRollback(async (tx) => {
      await imported(tx);
      const [v] = await tx.select().from(routes).where(eq(routes.code, '9000V'));
      const w = await driverNamed(tx, 'William Joseph');
      await setAssignment(tx, owner, { date: '2026-06-20', routeId: v!.id, payee: { driverId: w!.id } });
      await recheckForDate(tx, owner, '2026-06-20');
      const week = await loadTforceWeek(tx, owner, WEEK);
      expect(week.exceptions.filter((e) => e.status === 'open' && e.type === 'no_pieces').map((e) => [e.route, e.date, e.payee])).toEqual([['9000V', '2026-06-20', 'William Joseph']]);
    }));
});
