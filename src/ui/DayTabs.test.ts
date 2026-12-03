import { describe, expect, it } from 'vitest';
import { dayTabs } from './DayTabs';

describe('Today tabs: one per active client', () => {
  const tforce = { code: 'tforce', name: 'T-Force', driverSource: 'daily_list' as const };
  const hovership = { code: 'hovership', name: 'Hovership', driverSource: 'report_code' as const };

  it('adds a client created later, with its own address', () => {
    const metrics = { code: 'metrics', name: 'METRICS', driverSource: 'daily_list' as const };
    expect(dayTabs([hovership, tforce, metrics])).toEqual([
      { code: 'tforce', name: 'T-Force', to: '/tforce/today', op: undefined },
      { code: 'hovership', name: 'Hovership', to: '/hovership/today' },
      { code: 'metrics', name: 'METRICS', to: '/tforce/today', op: 'metrics' },
    ]);
  });

  it('keeps the two original tabs when nothing was added', () => {
    expect(dayTabs([hovership, tforce]).map((x) => x.code)).toEqual(['tforce', 'hovership']);
  });
});
