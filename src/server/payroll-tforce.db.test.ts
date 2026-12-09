import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { serviceTypes, workView } from '~/db/schema';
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
