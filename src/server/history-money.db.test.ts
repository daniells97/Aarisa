import { describe, expect, it } from 'vitest';
import { HOVERSHIP_CSV, actorAs, clearHovership, withRollback, payDates } from '../../tests/helpers/db';
import { users } from '~/db/schema';
import { importHovership } from './hovership';
import { loadHistoryMoney } from './history-money';

describe('history money tabs (server)', () => {
  it('lists the payments whose days touch the dates, and client lines for work in them', () =>
    withRollback(async (tx) => {
      await clearHovership(tx);
      await importHovership(tx, actorAs('owner'), { fileName: 'f.csv', text: HOVERSHIP_CSV });
      const [u] = await tx.insert(users).values({ zitadelSub: 'test:hm-owner', name: 'Owner H', email: 'hm@test', role: 'owner' }).returning();
      const owner = actorAs('owner', u!.id);
      const runId = await payDates(tx, owner, 'hovership', '2026-06-15', '2026-06-21');
      const m = await loadHistoryMoney(tx, owner, { from: '2026-06-17', to: '2026-06-30', operation: 'hovership' }, '2026-07-01');
      const run = m.payments.runs.find((r) => r.runId === runId);
      expect(run).toMatchObject({ operation: 'hovership', start: '2026-06-15', end: '2026-06-21' });
      expect(run!.payCents).toBeGreaterThan(0);
      expect(m.payments.openCents).toBe(run!.payCents);
      expect(m.person).toBeNull();
      // Dates before the payment: it isn't there.
      const before = await loadHistoryMoney(tx, owner, { from: '2026-06-01', to: '2026-06-14', operation: 'hovership' }, '2026-07-01');
      expect(before.payments.runs.some((r) => r.runId === runId)).toBe(false);
      // Client lines: every one touches the dates; the totals add up.
      const c = m.collections;
      expect(c.lines.every((l) => l.operation === 'hovership')).toBe(true);
      expect(c.expectedCents).toBe(c.lines.reduce((s, l) => s + (l.expectedCents ?? 0), 0));
    }));

  it('is for the roles that see money', () =>
    withRollback(async (tx) => {
      await expect(loadHistoryMoney(tx, actorAs('dispatcher'), { from: '2026-06-01', to: '2026-06-30' }, '2026-07-01')).rejects.toThrow();
      await expect(loadHistoryMoney(tx, actorAs('finance'), { from: '2026-06-01', to: '2026-06-30' }, '2026-07-01')).resolves.toBeTruthy();
    }));
});
