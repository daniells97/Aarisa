import { describe, expect, it } from 'vitest';
import { needsPastDayConfirm } from './PastDayGuard';

describe('past day confirmation', () => {
  it('today, yesterday and the day before change freely; 3 days back or more asks', () => {
    const today = '2026-12-08';
    expect(['2026-12-09', '2026-12-08', '2026-12-07', '2026-12-06'].map((d) => needsPastDayConfirm(d, today))).toEqual([false, false, false, false]);
    expect(['2026-12-05', '2026-12-01', '2026-06-16'].map((d) => needsPastDayConfirm(d, today))).toEqual([true, true, true]);
  });
});
