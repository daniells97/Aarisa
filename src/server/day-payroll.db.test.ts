import { describe, expect, it } from 'vitest';
import { withRollback } from '../../tests/helpers/db';
import { dayPayrollState, getOperation } from './ops';

describe('day already checked or in payroll', () => {
  it('a day whose client report is loaded is checked; a day without one is not', () =>
    withRollback(async (tx) => {
      const tf = await getOperation(tx, 'tforce');
      expect((await dayPayrollState(tx, tf, '2026-06-16')).crossed).toBe(true); // seeded T-Force report, week of June 15
      expect(await dayPayrollState(tx, tf, '2027-01-05')).toEqual({ crossed: false, run: null });
    }));
});
