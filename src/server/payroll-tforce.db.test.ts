import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { serviceTypes, settlementLines, workView } from '~/db/schema';
import { and } from 'drizzle-orm';
import { paidPerPiece } from './claims';
import { TFORCE_CSV, actorAs, clearTforceReports, withRollback, contractorNamed, payDates } from '../../tests/helpers/db';
import { approveDays } from './approvals';
import { approveRun, loadRun } from './payroll';
import { importTforce, loadTforceWeek, resolveTforceException } from './tforce';
import { addRate } from './setup';

const owner = actorAs('owner');

describe('T-Force payroll (server)', () => {
  it("days with open differences can't be approved (rule 6) and a payment waits for missing e-commerce rates", () =>
    withRollback(async (tx) => {
      await clearTforceReports(tx);
      await importTforce(tx, owner, { fileName: 't.csv', text: TFORCE_CSV });
      // Days with open differences can't be approved, so they can't be paid.
      await expect(approveDays(tx, owner, { operation: 'tforce', from: '2026-06-15', to: '2026-06-21' })).rejects.toMatchObject({ code: 'open_exceptions' });
      const week = await loadTforceWeek(tx, owner, '2026-06-15');
      for (const e of week.exceptions.filter((x) => x.status === 'open')) {
        await resolveTforceException(tx, owner, e.id, e.type === 'low_pieces' ? { action: 'pay_as_reported' } : { action: 'not_ours' });
      }
      const RUN = await payDates(tx, owner, 'tforce', '2026-06-15', '2026-06-21');
      const run = await loadRun(tx, owner, RUN);
      expect(run.status).toBe('draft');
      expect(run.blockers.map((b) => b.kind)).toEqual(['missing_rates']);
      await expect(approveRun(tx, owner, RUN, run.totals.payCents)).rejects.toMatchObject({ code: 'run_not_ready' });
    }));

  it("revenue and the expected settlement are what T-Force's report says it pays (its Payment), not a rate table", () =>
    withRollback(async (tx) => {
      await clearTforceReports(tx);
      // The June sample with a Payment column: $2.90 a piece, as most stops in T-Force's report of Aug 2–8.
      const [head, ...lines] = TFORCE_CSV.trim().split(/\r?\n/);
      const text = [`${head},payment`, ...lines.map((l) => `${l},${(Number(l.split(',')[2]) * 2.9).toFixed(2)}`)].join('\n');
      await importTforce(tx, owner, { fileName: 'tforce_payment.csv', text });
      const week = await loadTforceWeek(tx, owner, '2026-06-15');
      for (const e of week.exceptions.filter((x) => x.status === 'open')) {
        await resolveTforceException(tx, owner, e.id, e.type === 'low_pieces' ? { action: 'pay_as_reported' } : { action: 'not_ours' });
      }
      // Only the driver's rate is set: no client rate at all.
      const [ecom] = await tx.select().from(serviceTypes).where(eq(serviceTypes.code, 'ecommerce'));
      await addRate(tx, owner, { serviceTypeId: ecom!.id, tierId: null, clientRateCents: null, driverRateCents: 225, effectiveFrom: '2026-06-01' });
      const RUN = await payDates(tx, owner, 'tforce', '2026-06-15', '2026-06-21');
      const run = await loadRun(tx, owner, RUN);
      // 4,876 pieces of our routes (9000Z Thursday is not ours) × $2.90, against × $2.25 to the drivers.
      expect(run.totals).toMatchObject({ packages: 4_876, payCents: 4_876 * 225, revenueCents: 4_876 * 290, profitCents: 4_876 * 65 });
      const [line] = await tx.select().from(settlementLines).where(and(eq(settlementLines.periodStart, '2026-06-15'), eq(settlementLines.kind, 'weekly_statement')));
      expect(line?.expectedCents).toBe(4_876 * 290);
      // Approval keeps the reported amount as the route-day's revenue.
      await approveRun(tx, owner, RUN, run.totals.payCents);
      const [rec] = await tx.select().from(workView).where(and(eq(workView.date, '2026-06-15'), eq(workView.pieces, 45)));
      expect(rec).toMatchObject({ reportedAmountCents: 45 * 290, revenueCents: 45 * 290, driverPayCents: 45 * 225 });
    }));

  it("without Payment and without a client rate, revenue and profit stay unknown instead of a $0 revenue", () =>
    withRollback(async (tx) => {
      await clearTforceReports(tx);
      await importTforce(tx, owner, { fileName: 't.csv', text: TFORCE_CSV });
      const week = await loadTforceWeek(tx, owner, '2026-06-15');
      for (const e of week.exceptions.filter((x) => x.status === 'open')) {
        await resolveTforceException(tx, owner, e.id, e.type === 'low_pieces' ? { action: 'pay_as_reported' } : { action: 'not_ours' });
      }
      const [ecom] = await tx.select().from(serviceTypes).where(eq(serviceTypes.code, 'ecommerce'));
      await addRate(tx, owner, { serviceTypeId: ecom!.id, tierId: null, clientRateCents: null, driverRateCents: 225, effectiveFrom: '2026-06-01' });
      const run = await loadRun(tx, owner, await payDates(tx, owner, 'tforce', '2026-06-15', '2026-06-21'));
      expect(run).toMatchObject({ revenueUnknown: true, totals: { payCents: 4_876 * 225, revenueCents: null, profitCents: null } });
      expect(run.warnings.negativeDayCount).toBe(0);
      expect(run.lines.every((l) => l.marginCents == null)).toBe(true);
    }));

  it('a claimed piece is worth what the report paid a piece there', () => {
    expect(paidPerPiece([{ pieces: 1, reportedAmountCents: 290 }, { pieces: 1, reportedAmountCents: 280 }, { pieces: 3, reportedAmountCents: null }])).toBe(285);
    expect(paidPerPiece([{ pieces: 5, reportedAmountCents: null }])).toBeNull();
  });

  it('with exceptions cleared and a rate added, Puma is paid as one party and approval snapshots each route-day', () =>
    withRollback(async (tx) => {
      await clearTforceReports(tx);
      await importTforce(tx, owner, { fileName: 't.csv', text: TFORCE_CSV });
      const week = await loadTforceWeek(tx, owner, '2026-06-15');
      for (const e of week.exceptions.filter((x) => x.status === 'open')) {
        await resolveTforceException(tx, owner, e.id, e.type === 'low_pieces' ? { action: 'pay_as_reported' } : { action: 'not_ours' });
      }
      // Illustrative rate for the test only (open question 4): client $1.50, driver $1.10 per piece.
      const [ecom] = await tx.select().from(serviceTypes).where(eq(serviceTypes.code, 'ecommerce'));
      await addRate(tx, owner, { serviceTypeId: ecom!.id, tierId: null, clientRateCents: 150, driverRateCents: 110, effectiveFrom: '2026-06-01' });
      const RUN = await payDates(tx, owner, 'tforce', '2026-06-15', '2026-06-21');
      const run = await loadRun(tx, owner, RUN);
      expect(run.status).toBe('ready');
      // 4,910 pieces minus the 34 on 9000Z Thursday marked "not our route".
      expect(run.totals).toMatchObject({ packages: 4_876, routeDays: 73, payCents: 4_876 * 110 });
      const puma = await contractorNamed(tx, 'Puma');
      const pumaLine = run.lines.find((l) => l.contractorId === puma!.id)!;
      expect(pumaLine).toMatchObject({ name: 'Puma', contractor: true, routeDays: 10, packages: 685 });
      await approveRun(tx, owner, RUN, run.totals.payCents);
      const recs = await tx.select().from(workView).where(eq(workView.date, '2026-06-17'));
      expect(recs.filter((r) => r.contractorId === puma!.id).every((r) => r.driverRateCents === 110 && r.driverPayCents === r.pieces * 110)).toBe(true);
      expect((await loadRun(tx, owner, RUN)).status).toBe('approved');
    }));
});
