import { describe, expect, it } from 'vitest';
import { HOVERSHIP_CSV, actorAs, clearHovership, withRollback, payDates } from '../../tests/helpers/db';
import { users } from '~/db/schema';
import { importHovership } from './hovership';
import { loadPayrollDetail } from './payroll-detail';

describe('payroll by driver (server)', () => {
  it('splits each person by days not approved, approved and paid; totals add up; one client or all', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, actorAs('owner'), { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const [u] = await tx.insert(users).values({ zitadelSub: 'test:pd-owner', name: 'Owner P', email: 'pd@test', role: 'owner' }).returning();
      const owner = actorAs('owner', u!.id);
      const before = await loadPayrollDetail(tx, owner, { from: '2026-06-15', to: '2026-06-21', operation: 'hovership' });
      expect(before.people.length).toBeGreaterThan(0);
      expect(before.people.every((p) => p.state === 'not_approved')).toBe(true);
      expect(before.totals.paidCents).toBe(0);
      await payDates(tx, owner, 'hovership', '2026-06-15', '2026-06-21');
      const after = await loadPayrollDetail(tx, owner, { from: '2026-06-15', to: '2026-06-21', operation: 'hovership' });
      const T = after.totals;
      expect(T.grossCents).toBe(before.totals.grossCents);
      expect(T.notApprovedCents).toBe(0);
      expect(T.paidCents + T.approvedCents).toBe(T.grossCents);
      expect(T.grossCents).toBe(T.workCents + T.bonusCents + T.extraCents);
      for (const p of after.people) {
        expect(p.days.length).toBe(p.routeDays);
        expect(p.netCents).toBe(p.grossCents - p.repaidCents);
        expect(p.clients).toEqual(['hovership']);
      }
      // All clients: Hovership's people are there with the same money.
      const all = await loadPayrollDetail(tx, owner, { from: '2026-06-15', to: '2026-06-21' });
      const hs = after.people[0]!;
      expect(all.people.find((p) => p.key === hs.key)!.days.filter((d) => d.client === 'hovership').length).toBe(hs.routeDays);
    }));

  it('every role that sees payroll can read it; it shows driver pay only', () =>
    withRollback(async (tx) => {
      const d = await loadPayrollDetail(tx, actorAs('dispatcher'), { from: '2026-06-15', to: '2026-06-21' });
      expect(JSON.stringify(d)).not.toMatch(/revenue|clientRate|margin/i);
    }));
});
