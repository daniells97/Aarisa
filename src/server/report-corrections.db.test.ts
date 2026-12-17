import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { approvedDays, auditLog, operations, settlementLines, users, workRecords } from '~/db/schema';
import { HOVERSHIP_CSV, TFORCE_CSV, actorAs, clearHovership, clearTforceReports, withRollback } from '../../tests/helpers/db';
import { ForbiddenError } from './actor';
import { importHovership, loadHovershipWeek } from './hovership';
import { claimCorrectedPieces, correctRecord, loadRecord, removeRecord, restoreRecord, undoCorrection } from './report-corrections';
import { importTforce, loadTforceWeek } from './tforce';

// The owner corrects a loaded report by hand (client request, Dec 9 2026). June sample data (pnpm db:seed).
const WEEK = '2026-06-14';

/** An owner with a name, as the change must say who made it. */
async function ownerNamed(tx: Tx, name = 'Daniel Owner') {
  const [u] = await tx.insert(users).values({ zitadelSub: `test:rr-${crypto.randomUUID()}`, name, email: `rr-${crypto.randomUUID()}@test`, role: 'owner' }).returning();
  return { ...actorAs('owner'), userId: u!.id, name };
}

async function tforceWeek(tx: Tx) {
  await clearTforceReports(tx);
  const owner = await ownerNamed(tx);
  await importTforce(tx, owner, { fileName: 'tforce_pieces_jun2026.csv', text: TFORCE_CSV });
  return owner;
}

const ref = { operation: 'tforce', date: '2026-06-18', route: '9000W' };

describe('correcting a loaded report by hand', () => {
  it("pieces corrected up on a report that says what T-Force pays can be claimed once, at what it paid a piece", () =>
    withRollback(async (tx) => {
      await clearTforceReports(tx);
      const owner = await ownerNamed(tx);
      const [head, ...lines] = TFORCE_CSV.trim().split(/\r?\n/);
      const text = [`${head},payment`, ...lines.map((l) => `${l},${(Number(l.split(',')[2]) * 2.9).toFixed(2)}`)].join('\n');
      await importTforce(tx, owner, { fileName: 'tforce_payment.csv', text });
      const at = { operation: 'tforce', date: '2026-06-15', route: '9000A' };
      const rec = await loadRecord(tx, owner, at);
      expect(rec.claim).toBeNull(); // nothing corrected yet
      const expected = async () => (await tx.select().from(settlementLines).where(and(eq(settlementLines.periodStart, WEEK), eq(settlementLines.kind, 'weekly_statement'))))[0]!.expectedCents;
      const before = await expected();
      await correctRecord(tx, owner, { executionId: rec.executionId!, lines: [{ id: rec.lines[0]!.id, pieces: 49 }], note: 'Driver scanned 49' });
      // T-Force will pay what it reported: the expected payment stays; the 4 extra pieces are a claim at $2.90.
      expect(await expected()).toBe(before);
      expect((await loadRecord(tx, owner, at)).claim).toEqual({ reported: 45, quantity: 4, cents: 1160, claimed: false });
      expect((await loadRecord(tx, actorAs('dispatcher'), at)).claim).toBeNull();
      await expect(claimCorrectedPieces(tx, actorAs('finance', owner.userId), { executionId: rec.executionId! })).rejects.toBeInstanceOf(ForbiddenError);

      const out = await claimCorrectedPieces(tx, owner, { executionId: rec.executionId! });
      const [line] = await tx.select().from(settlementLines).where(eq(settlementLines.id, out.settlementLineId));
      expect(line).toMatchObject({ kind: 'claim_adjustment', expectedCents: 1160, status: 'claim_ready', reference: '9000A 2026-06-15: 45 pieces reported, 49 counted' });
      expect((await loadRecord(tx, owner, at)).claim).toMatchObject({ claimed: true });
      await expect(claimCorrectedPieces(tx, owner, { executionId: rec.executionId! })).rejects.toMatchObject({ code: 'already_claimed' });
      // Not a difference of the weekly check: it neither shows there nor blocks payroll.
      const week = await loadTforceWeek(tx, owner, WEEK);
      expect(week.exceptions.some((e) => e.route === '9000A' && e.date === '2026-06-15')).toBe(false);
    }));

  it('T-Force: the owner changes pieces; the report number, who, when and why stay; the check follows', () =>
    withRollback(async (tx) => {
      const owner = await tforceWeek(tx);
      const before = await loadTforceWeek(tx, owner, WEEK);
      const low = before.exceptions.find((e) => e.route === '9000W' && e.status === 'open')!;
      expect(low.type).toBe('low_pieces');

      const rec = await loadRecord(tx, owner, ref);
      expect(rec).toMatchObject({ canEdit: true, corrected: null, removed: null, lock: null });
      expect(rec.lines).toHaveLength(1);
      expect(rec.lines[0]).toMatchObject({ pieces: 1, reportPieces: 1 });

      await correctRecord(tx, owner, { executionId: rec.executionId!, lines: [{ id: rec.lines[0]!.id, pieces: 80 }], note: 'Client confirmed 80 by email' });
      const after = await loadRecord(tx, owner, ref);
      expect(after.lines[0]).toMatchObject({ pieces: 80, reportPieces: 1 });
      expect(after.corrected).toMatchObject({ by: 'Daniel Owner', note: 'Client confirmed 80 by email' });

      const week = await loadTforceWeek(tx, owner, WEEK);
      expect(week.summary.pieces).toBe(before.summary.pieces + 79);
      expect(week.exceptions.find((e) => e.id === low.id)!.status).toBe('resolved'); // 80 is within the usual range
      expect(week.grid.find((g) => g.route === '9000W')!.marks[week.days.indexOf('2026-06-18')]).toBe('corrected');
      expect(week.edits).toEqual([expect.objectContaining({ kind: 'corrected', route: '9000W', reportPieces: 1, pieces: 80, by: 'Daniel Owner', note: 'Client confirmed 80 by email' })]);

      const log = await tx.select().from(auditLog).where(and(eq(auditLog.tableName, 'work_records'), eq(auditLog.recordId, rec.lines[0]!.id)));
      expect(log.some((l) => l.action === 'update' && l.userId === owner.userId)).toBe(true);

      // Back to the report's number: the difference the correction closed opens again.
      await undoCorrection(tx, owner, { executionId: rec.executionId! });
      const undone = await loadTforceWeek(tx, owner, WEEK);
      expect(undone.summary.pieces).toBe(before.summary.pieces);
      expect(undone.exceptions.find((e) => e.id === low.id)!.status).toBe('open');
      expect(undone.edits).toEqual([]);
    }));

  it('T-Force: removing a record leaves it out of pay and billing, the check sees no pieces, and it can be restored', () =>
    withRollback(async (tx) => {
      const owner = await tforceWeek(tx);
      const before = await loadTforceWeek(tx, owner, WEEK);
      const rec = await loadRecord(tx, owner, { ...ref, date: '2026-06-17' });
      const pieces = rec.lines.reduce((s, l) => s + l.pieces, 0);

      await removeRecord(tx, owner, { executionId: rec.executionId!, note: 'Duplicated in the report' });
      const week = await loadTforceWeek(tx, owner, WEEK);
      expect(week.summary.pieces).toBe(before.summary.pieces - pieces);
      expect(week.exceptions.some((e) => e.status === 'open' && e.type === 'no_pieces' && e.route === '9000W' && e.date === '2026-06-17')).toBe(true);
      const row = week.grid.find((g) => g.route === '9000W')!;
      expect(row.cells[week.days.indexOf('2026-06-17')]).toBeNull();
      expect(row.marks[week.days.indexOf('2026-06-17')]).toBe('removed');
      expect(week.edits[0]).toMatchObject({ kind: 'removed', reportPieces: pieces, by: 'Daniel Owner', note: 'Duplicated in the report' });
      expect((await loadRecord(tx, owner, { ...ref, date: '2026-06-17' })).removed).toMatchObject({ by: 'Daniel Owner' });
      // The date still counts as loaded: the same dates show the preview, which names the hand change.
      const again = await importTforce(tx, owner, { fileName: 'again.csv', text: TFORCE_CSV + '\n' });
      expect(again).toMatchObject({ status: 'repeated' });
      expect((again as { handEdits: { kind: string }[] }).handEdits).toEqual([expect.objectContaining({ kind: 'removed', date: '2026-06-17' })]);

      await restoreRecord(tx, owner, { executionId: rec.executionId! });
      const back = await loadTforceWeek(tx, owner, WEEK);
      expect(back.summary.pieces).toBe(before.summary.pieces);
      expect(back.exceptions.some((e) => e.status === 'open' && e.type === 'no_pieces' && e.route === '9000W' && e.date === '2026-06-17')).toBe(false);
      expect(back.edits).toEqual([]);
    }));

  it('only the owner corrects, always with a reason, and never on an approved day', () =>
    withRollback(async (tx) => {
      const owner = await tforceWeek(tx);
      const rec = await loadRecord(tx, owner, ref);
      const lines = [{ id: rec.lines[0]!.id, pieces: 5 }];
      for (const role of ['finance', 'dispatcher', 'viewer'] as const) {
        await expect(correctRecord(tx, actorAs(role, owner.userId), { executionId: rec.executionId!, lines, note: 'x' })).rejects.toBeInstanceOf(ForbiddenError);
        await expect(removeRecord(tx, actorAs(role, owner.userId), { executionId: rec.executionId!, note: 'x' })).rejects.toBeInstanceOf(ForbiddenError);
        expect((await loadRecord(tx, actorAs(role), ref)).canEdit).toBe(false);
      }
      await expect(correctRecord(tx, owner, { executionId: rec.executionId!, lines, note: '  ' })).rejects.toMatchObject({ code: 'reason_required' });
      await expect(removeRecord(tx, owner, { executionId: rec.executionId!, note: '' })).rejects.toMatchObject({ code: 'reason_required' });
      await expect(correctRecord(tx, owner, { executionId: rec.executionId!, lines: [{ id: rec.lines[0]!.id, pieces: 1 }], note: 'same' })).rejects.toMatchObject({ code: 'nothing_changed' });

      const [op] = await tx.select().from(operations).where(eq(operations.code, 'tforce'));
      await tx.insert(approvedDays).values({ operationId: op!.id, date: ref.date, approvedBy: owner.userId });
      expect(await loadRecord(tx, owner, ref)).toMatchObject({ lock: 'approved', canEdit: false });
      await expect(correctRecord(tx, owner, { executionId: rec.executionId!, lines, note: 'late' })).rejects.toMatchObject({ code: 'day_approved' });
      await expect(removeRecord(tx, owner, { executionId: rec.executionId!, note: 'late' })).rejects.toMatchObject({ code: 'day_approved' });
    }));

  it('Hovership: a driver-day corrected by tier changes route pay; removed, the day leaves the week', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      const owner = await ownerNamed(tx);
      await importHovership(tx, owner, { fileName: 'hovership_details_jun2026.csv', text: HOVERSHIP_CSV });
      const week = await loadHovershipWeek(tx, owner, WEEK);
      const driver = week.drivers[0]!;
      const day = driver.days[0]!;
      const r = { operation: 'hovership', date: day.date, driverId: driver.driverId };
      const rec = await loadRecord(tx, owner, r);
      expect(rec.canEdit).toBe(true);
      expect(rec.lines.reduce((s, l) => s + l.pieces, 0)).toBe(day.t13 + day.t4 + day.stat);

      const line = rec.lines.find((l) => l.pieces > 0)!;
      await correctRecord(tx, owner, { executionId: rec.executionId!, lines: [{ id: line.id, pieces: line.pieces + 10 }], note: 'Recount' });
      const fixed = await loadHovershipWeek(tx, owner, WEEK);
      const fd = fixed.drivers.find((d) => d.driverId === driver.driverId)!.days.find((d) => d.date === day.date)!;
      expect(fd.t13 + fd.t4 + fd.stat).toBe(day.t13 + day.t4 + day.stat + 10);
      expect(fd.mark).toBe('corrected');
      expect(fd.routePayCents).toBeGreaterThan(day.routePayCents ?? 0);
      expect(fixed.totals.revenueCents).toBeGreaterThan(week.totals.revenueCents!);

      await removeRecord(tx, owner, { executionId: rec.executionId!, note: 'Not ours' });
      const gone = await loadHovershipWeek(tx, owner, WEEK);
      const left = gone.drivers.find((d) => d.driverId === driver.driverId);
      expect(left?.days.some((d) => d.date === day.date && d.t13 + d.t4 + d.stat > 0) ?? false).toBe(false);
      expect(gone.edits).toEqual([expect.objectContaining({ kind: 'removed', driverId: driver.driverId, date: day.date, by: 'Daniel Owner', note: 'Not ours' })]);
      const rows = await tx.select().from(workRecords).where(eq(workRecords.executionId, rec.executionId!));
      expect(rows.every((w) => w.removedAt && w.removedBy === owner.userId)).toBe(true);
    }));
});
