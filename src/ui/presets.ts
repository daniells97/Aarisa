import { addDays, weekStart } from '~/domain/dates';

const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
const monthEnd = (d: string) => addDays(monthStart(addDays(monthStart(d), 32)), -1);

/** Quick dates (payroll and reviews): this week, last week, last two weeks, this month, last month. */
export function presets(today: string) {
  const w = weekStart(today);
  const lastMonth = addDays(monthStart(today), -1);
  return [
    { key: 'pdt.pre.week', from: w, to: addDays(w, 6), week: true },
    { key: 'pdt.pre.lastWeek', from: addDays(w, -7), to: addDays(w, -1), week: true },
    { key: 'pdt.pre.twoWeeks', from: addDays(w, -7), to: addDays(w, 6), week: false },
    { key: 'pdt.pre.month', from: monthStart(today), to: monthEnd(today), week: false },
    { key: 'pdt.pre.lastMonth', from: monthStart(lastMonth), to: lastMonth, week: false },
  ] as const;
}
