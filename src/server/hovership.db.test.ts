import type { RepeatPreview } from './imports';
import { describe, expect, it } from 'vitest';
import { driverProfile } from './people';
import { and, eq } from 'drizzle-orm';
import { approvedDays, auditLog, payPeriods, payrollRuns, users, workView } from '~/db/schema';
import { ALL_ROLES, HOVERSHIP_CSV, actorAs, clearHovership, withRollback, driverWithCode } from '../../tests/helpers/db';
import { ForbiddenError } from './actor';
import { importHovership, loadHovershipWeek, resolveUnknownCode, setBonus } from './hovership';

const owner = actorAs('owner');
const header = 'pod_date,driver_code,driver_name,tier1,tier2,tier3,tier4,stat,stem,stem_reason,bonus,total_route,total_profit';

describe('Hovership import (server)', () => {
  it('imports the June sample and the week of June 15 to 21 matches spec §9', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      const out = await importHovership(tx, owner, { fileName: 'hovership_details_jun2026.csv', text: HOVERSHIP_CSV });
      // Two STEM amounts in the file have no reason ($1,075 and $102): the import waits for someone to classify them.
      expect(out).toMatchObject({ status: 'partial', rows: 319, unknownCodes: [], badLines: [], totalsMismatch: [], stemToReview: 2 });
      const week = await loadHovershipWeek(tx, actorAs('finance'), '2026-06-15');
      expect(week.totals).toMatchObject({
        rows: 51, drivers: 17, t13: 2496, t4: 57, stat: 19, bonusCents: 909_75, driverPayCents: 7_344_50,
        revenueCents: 7_792_00, stemCents: 775_00, operationProfitCents: 1_222_50, marginSumCents: 447_50,
      });
      expect(week.importState?.status).toBe('partial');
      expect(week.period).toEqual({ start: '2026-06-08', end: '2026-06-21' });
      expect(week.lostMoney.length).toBeGreaterThan(0);
      // The same file again: a preview that says so; replacing with it is refused.
      expect(await importHovership(tx, owner, { fileName: 'again.csv', text: HOVERSHIP_CSV })).toMatchObject({ status: 'repeated', identical: true, counts: { changed: 0, added: 0, gone: 0 } });
      await expect(importHovership(tx, owner, { fileName: 'again.csv', text: HOVERSHIP_CSV, repeat: 'replace' })).rejects.toMatchObject({ code: 'already_imported' });
    }));

  it('hides revenue, margins and STEM from dispatchers', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, owner, { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const week = await loadHovershipWeek(tx, actorAs('dispatcher'), '2026-06-15');
      expect(week.totals.driverPayCents).toBe(7_344_50);
      expect([week.totals.revenueCents, week.totals.stemCents, week.totals.operationProfitCents]).toEqual([null, null, null]);
      expect(week.drivers.every((d) => d.marginCents === null && d.days.every((x) => x.revenueCents === null))).toBe(true);
      expect(week.rates.every((r) => r.clientCents === null)).toBe(true);
      expect(week.lostMoney).toEqual([]);
    }));

  it('a second file for days already loaded shows what changes; then replaces those days or loads only the new ones', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, owner, { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const before = await loadHovershipWeek(tx, owner, '2026-06-15');
      const other = `${header}\n2026-06-15,DUB061,Robert Arteaga,1,0,0,0,0,0,,0,,\n2026-08-03,DUB061,Robert Arteaga,7,0,0,0,0,0,,0,,\n`;
      const preview = await importHovership(tx, owner, { fileName: 'g.csv', text: other });
      expect(preview).toMatchObject({ status: 'repeated', identical: false, dates: ['2026-06-15'], newDates: ['2026-08-03'], lockedDates: [], canReplace: true });
      const p = preview as RepeatPreview;
      expect(p.changes.find((c) => c.code === 'DUB061')).toMatchObject({ after: 1 });
      expect(p.counts.gone).toBeGreaterThan(0); // the other drivers of June 15 aren't in this file
      expect(p.previous[0]).toMatchObject({ fileName: 'f.csv' });
      // Nothing was saved by the preview.
      expect((await loadHovershipWeek(tx, owner, '2026-06-15')).totals.rows).toBe(before.totals.rows);
      // Replace: owner only; June 15 becomes what the file says.
      await expect(importHovership(tx, actorAs('finance'), { fileName: 'g.csv', text: other, repeat: 'replace' })).rejects.toBeInstanceOf(ForbiddenError);
      const out = await importHovership(tx, owner, { fileName: 'g.csv', text: other, repeat: 'replace' });
      expect(out).toMatchObject({ status: 'done', rows: 2, replaced: { dates: ['2026-06-15'], kept: [] } });
      const day = (await loadHovershipWeek(tx, owner, '2026-06-15')).drivers.flatMap((d) => d.days).filter((d) => d.date === '2026-06-15');
      expect(day.map((d) => [d.t13, d.t4, d.stat, d.bonusCents])).toEqual([[1, 0, 0, 0]]);
    }));

  it('"only the new days" leaves the days already loaded as they were', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, owner, { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const before = await loadHovershipWeek(tx, owner, '2026-06-15');
      const other = `${header}\n2026-06-15,DUB061,Robert Arteaga,1,0,0,0,0,0,,0,,\n2026-08-03,DUB061,Robert Arteaga,7,0,0,0,0,0,,0,,\n`;
      expect(await importHovership(tx, owner, { fileName: 'g.csv', text: other, repeat: 'new_only' })).toMatchObject({ status: 'done', rows: 1 });
      expect((await loadHovershipWeek(tx, owner, '2026-06-15')).totals).toEqual(before.totals);
      expect((await loadHovershipWeek(tx, owner, '2026-08-03')).totals.rows).toBe(1);
      // Nothing new in a file of loaded days only.
      const old = `${header}\n2026-06-15,DUB061,Robert Arteaga,1,0,0,0,0,0,,0,,\n`;
      expect(await importHovership(tx, owner, { fileName: 'h.csv', text: old, repeat: 'new_only' })).toMatchObject({ status: 'failed', reason: 'nothing_new' });
    }));

  it('saves nothing when the layout changed, then continues with the confirmed column', () =>
    withRollback(async (tx) => {
      const op = await clearHovership(tx);
      const text = 'POD Date,Driver #,Tier 1,Tier 2,Tier 3,Tier 4,Stat,Stem,Bonus\n2026-09-07,DUB061,10,0,0,0,0,0,0\n';
      const first = await importHovership(tx, owner, { fileName: 'x.csv', text });
      expect(first).toMatchObject({ status: 'layout_changed', suggestions: [{ column: 'DriverCode', header: 'Driver #' }] });
      expect(await tx.select().from(workView).where(eq(workView.operationId, op.id))).toHaveLength(0);
      // The confirmation names the layout column (its id) and the header to read it from.
      const field = (first as { suggestions: { field: string }[] }).suggestions[0]!.field;
      const second = await importHovership(tx, owner, { fileName: 'x.csv', text, columnOverride: { [field]: 'Driver #' } });
      expect(second).toMatchObject({ status: 'done', rows: 1 });
    }));

  it('keeps unknown codes out until someone says who they are', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      const text = `${header}\n2026-09-07,DUB061,Robert Arteaga,10,0,0,0,0,0,,0,25,5\n2026-09-07,NEW001,Nuevo Uno,0,30,0,2,0,0,,0,,\n2026-09-08,NEW001,Nuevo Uno,0,20,0,0,0,0,,0,,\n`;
      const out = await importHovership(tx, owner, { fileName: 'n.csv', text });
      expect(out).toMatchObject({ status: 'partial', unknownCodes: [{ code: 'NEW001', name: 'Nuevo Uno', days: 2, packages: 52 }] });
      let week = await loadHovershipWeek(tx, owner, '2026-09-07');
      expect(week.totals.rows).toBe(1);
      expect(week.unknownCodes).toHaveLength(1);
      await expect(resolveUnknownCode(tx, actorAs('viewer'), week.unknownCodes[0]!.exceptionId, { action: 'new_driver', fullName: 'Nuevo Uno' }))
        .rejects.toBeInstanceOf(ForbiddenError);
      const { driverId } = await resolveUnknownCode(tx, actorAs('dispatcher'), week.unknownCodes[0]!.exceptionId, { action: 'new_driver', fullName: 'Nuevo Uno' });
      const d = await driverProfile(tx, driverId, '2026-06-30');
      expect(d).toMatchObject({ hovershipCode: 'NEW001', setupComplete: false });
      week = await loadHovershipWeek(tx, owner, '2026-09-07');
      expect(week.totals).toMatchObject({ rows: 3, t13: 60, t4: 2 });
      expect(week.unknownCodes).toEqual([]);
      expect(week.importState?.status).toBe('done');
    }));

  it('a new driver for an unknown code gets the whole driver form, with the code and the report name as alias', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      const text = `${header}\n2026-09-07,NEW002,Nuevo Dos,0,30,0,0,0,0,,0,,\n`;
      await importHovership(tx, owner, { fileName: 'n2.csv', text });
      const week = await loadHovershipWeek(tx, owner, '2026-09-07');
      const driver = { fullName: 'Pedro Nuevo Dos', hovershipCode: null, contractorId: null, phone: '510-555-0199', aliases: [], active: true,
        worksTforce: false, worksHovership: true, email: null, address: '1 Main St', licenseNumber: null, emergencyName: null, emergencyPhone: null };
      const { driverId } = await resolveUnknownCode(tx, owner, week.unknownCodes[0]!.exceptionId, { action: 'new_driver', fullName: driver.fullName, driver });
      const d = await driverProfile(tx, driverId, '2026-09-30');
      expect(d).toMatchObject({ fullName: 'Pedro Nuevo Dos', hovershipCode: 'NEW002', setupComplete: true, phone: '+15105550199', address: '1 Main St' });
      expect(d!.aliases).toContain('nuevo dos');
      expect((await loadHovershipWeek(tx, owner, '2026-09-07')).unknownCodes).toEqual([]);
    }));

  it('bonus edits are audited, role-checked and blocked once payroll is approved', () =>
    withRollback(async (tx) => {
      const op = await clearHovership(tx);
      await importHovership(tx, owner, { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const robert = await driverWithCode(tx, 'DUB061');
      const input = { driverId: robert!.id, date: '2026-06-15', bonusCents: 25_00 };
      for (const role of ALL_ROLES.filter((r) => r === 'dispatcher' || r === 'viewer')) {
        await expect(setBonus(tx, actorAs(role), input)).rejects.toBeInstanceOf(ForbiddenError);
      }
      const rec = await setBonus(tx, actorAs('finance'), input);
      const trail = await tx.select().from(auditLog).where(and(eq(auditLog.recordId, rec.id), eq(auditLog.action, 'update')));
      expect(trail).toHaveLength(1);
      // The week is paid: every day is in an approved payment.
      const [u] = await tx.insert(users).values({ zitadelSub: 'test:bonus-lock', name: 'Owner B', email: 'bl@test', role: 'owner' }).returning();
      const [period] = await tx.insert(payPeriods).values({ operationId: op.id, startDate: '2026-06-08', endDate: '2026-06-21' }).returning();
      const [run] = await tx.insert(payrollRuns).values({ payPeriodId: period!.id, status: 'approved' }).returning();
      await tx.insert(approvedDays).values(['15', '16', '17', '18', '19', '20', '21'].map((d) => ({ operationId: op.id, date: `2026-06-${d}`, approvedBy: u!.id, payrollRunId: run!.id })));
      await expect(setBonus(tx, owner, { ...input, bonusCents: 0 })).rejects.toMatchObject({ code: 'period_locked' });
      expect((await loadHovershipWeek(tx, owner, '2026-06-15')).canEditBonus).toBe(false);
    }));

  it('dispatchers and viewers cannot import', () =>
    withRollback(async (tx) => {
      for (const role of ['dispatcher', 'viewer'] as const) {
        await expect(importHovership(tx, actorAs(role), { fileName: 'f.csv', text: HOVERSHIP_CSV })).rejects.toBeInstanceOf(ForbiddenError);
      }
    }));
});
