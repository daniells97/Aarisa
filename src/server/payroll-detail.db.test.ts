import { describe, expect, it } from 'vitest';
import { HOVERSHIP_CSV, actorAs, clearHovership, withRollback, payDates } from '../../tests/helpers/db';
import { users } from '~/db/schema';
import { importHovership } from './hovership';
import { loadPayrollDetail } from './payroll-detail';
import { approvePayDates, editPayment, setDayBonus } from './pay-dates';
import { addLoan } from './driver-ledger';
import { markRunPaid } from './payroll';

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

  it('approves days and payment in one step with a loan repayment; edit reopens it; paid closes it', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, actorAs('owner'), { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const [u] = await tx.insert(users).values({ zitadelSub: 'test:pd-owner2', name: 'Owner Q', email: 'pq@test', role: 'owner' }).returning();
      const owner = actorAs('owner', u!.id);
      const range = { from: '2026-06-15', to: '2026-06-21', operation: 'hovership' };
      const d = await loadPayrollDetail(tx, owner, range);
      const pay = d.payments.find((p) => p.operation === 'hovership')!;
      expect(pay.unpaidCents).toBe(d.totals.grossCents);
      const person = d.people.find((p) => p.driverId)!;
      const loan = await addLoan(tx, owner, { driverId: person.driverId!, kind: 'advance', amountCents: 50_00, givenOn: '2026-06-16', note: null });
      // A changed total is refused.
      await expect(approvePayDates(tx, owner, { ...range, expectedCents: pay.unpaidCents + 1, deductions: [] })).rejects.toMatchObject({ code: 'total_changed' });
      const res = await approvePayDates(tx, owner, { ...range, expectedCents: pay.unpaidCents, deductions: [{ loanId: loan.id, amountCents: 20_00 }] });
      expect(res.payCents).toBe(pay.unpaidCents - 20_00);
      const after = await loadPayrollDetail(tx, owner, range);
      const hp = after.payments.find((p) => p.operation === 'hovership')!;
      expect(hp.unpaidDays).toBe(0);
      expect(hp.done[0]).toMatchObject({ status: 'approved', payCents: pay.unpaidCents - 20_00 });
      // Days are locked: a bonus is refused until the payment is edited.
      const day = after.people.find((p) => p.key === person.key)!.days[0]!;
      await expect(setDayBonus(tx, owner, { operation: 'hovership', date: day.date, driverId: person.driverId!, bonusCents: 5_00 })).rejects.toMatchObject({ code: 'period_locked' });
      await editPayment(tx, owner, hp.done[0]!.runId);
      const reopened = await loadPayrollDetail(tx, owner, range);
      expect(reopened.payments[0]!.open?.reopened).toBe(true);
      expect(reopened.deductedOnOpen[loan.id]).toBe(20_00);
      // While it is reopened, other dates can't be approved (that would move it).
      await expect(approvePayDates(tx, owner, { from: '2026-06-22', to: '2026-06-28', operation: 'hovership', expectedCents: 0, deductions: [] })).rejects.toMatchObject({ code: expect.stringMatching(/payment_reopened_other|total_changed|nothing_to_pay/) });
      const other = await loadPayrollDetail(tx, owner, { from: '2026-06-22', to: '2026-06-28', operation: 'hovership' });
      if (other.payments[0]?.unpaidCents) await expect(approvePayDates(tx, owner, { from: '2026-06-22', to: '2026-06-28', operation: 'hovership', expectedCents: other.payments[0].unpaidCents, deductions: [] })).rejects.toMatchObject({ code: 'payment_reopened_other' });
      await setDayBonus(tx, owner, { operation: 'hovership', date: day.date, driverId: person.driverId!, bonusCents: day.bonusCents + 5_00 });
      const again = await loadPayrollDetail(tx, owner, range);
      const res2 = await approvePayDates(tx, owner, { ...range, expectedCents: again.payments[0]!.unpaidCents, deductions: [{ loanId: loan.id, amountCents: 20_00 }] });
      expect(res2.runId).toBe(res.runId);
      expect(res2.payCents).toBe(pay.unpaidCents + 5_00 - 20_00);
      await markRunPaid(tx, owner, res2.runId);
      await expect(editPayment(tx, owner, res2.runId)).rejects.toMatchObject({ code: 'not_approved' });
    }));

  it('optionally pays only the people and days picked; the rest stays to approve and pay later', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, actorAs('owner'), { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const [u] = await tx.insert(users).values({ zitadelSub: 'test:pd-pick', name: 'Owner K', email: 'pk@test', role: 'owner' }).returning();
      const owner = actorAs('owner', u!.id);
      const range = { from: '2026-06-15', to: '2026-06-21', operation: 'hovership' };
      const d = await loadPayrollDetail(tx, owner, range);
      const [a, b] = d.people.filter((p) => p.payeeId && p.days.some((x) => !x.missingRate));
      const dayA = a!.days.find((x) => !x.missingRate)!;
      const cents = dayA.workCents + dayA.bonusCents + a!.extras.filter((x) => x.date === dayA.date).reduce((s, x) => s + x.payCents, 0);
      const items = [{ date: dayA.date, payeeId: a!.payeeId! }];
      await expect(approvePayDates(tx, owner, { ...range, expectedCents: cents + 1, deductions: [], items })).rejects.toMatchObject({ code: 'total_changed' });
      const res = await approvePayDates(tx, owner, { ...range, expectedCents: cents, deductions: [], items });
      expect(res.payCents).toBe(cents);
      const after = await loadPayrollDetail(tx, owner, range);
      const pa = after.people.find((p) => p.key === a!.key)!;
      expect(pa.days.find((x) => x.date === dayA.date)!.state).toBe('paid');
      expect(after.people.find((p) => p.key === b!.key)!.days.every((x) => x.state === 'not_approved')).toBe(true);
      // Paying it again is refused; the rest of the dates can still be paid the usual way, without paying it twice.
      await expect(approvePayDates(tx, owner, { ...range, expectedCents: cents, deductions: [], items })).rejects.toMatchObject({ code: 'dates_already_paid' });
      await markRunPaid(tx, owner, res.runId);
      // Another person's day that same date is still open to changes (only person A is paid there).
      if (b!.days.some((x) => x.date === dayA.date) && b!.driverId) await setDayBonus(tx, owner, { operation: 'hovership', date: dayA.date, driverId: b!.driverId, bonusCents: 1_00 });
      const rest = await loadPayrollDetail(tx, owner, range);
      const unpaid = rest.totals.grossCents - rest.totals.paidCents;
      const res2 = await approvePayDates(tx, owner, { ...range, expectedCents: unpaid, deductions: [] });
      expect(res2.payCents).toBe(unpaid);
      const end = await loadPayrollDetail(tx, owner, range);
      expect(end.totals.notApprovedCents + end.totals.approvedCents).toBe(0);
      expect(end.totals.paidCents).toBe(end.totals.grossCents);
    }));

  it('every role that sees payroll can read it; it shows driver pay only', () =>
    withRollback(async (tx) => {
      const d = await loadPayrollDetail(tx, actorAs('dispatcher'), { from: '2026-06-15', to: '2026-06-21' });
      expect(JSON.stringify(d)).not.toMatch(/revenue|clientRate|margin/i);
    }));
});
