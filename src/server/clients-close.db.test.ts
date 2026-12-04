import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { auditLog, clients, operations } from '~/db/schema';
import { actorAs, withRollback } from '../../tests/helpers/db';
import { closeContract, createClientWithContract, deleteContract, reopenContract } from './clients';
import { assertNotLocked, getOperation, listOperations } from './ops';

const NEW = { clientName: 'Close Test', contractName: 'Close Test', driverSource: 'daily_list' as const, payCycle: 'weekly' as const, cycleAnchor: '2026-06-01', paymentTermsDays: 30, weeklySettlementKind: 'weekly_statement' as const };

describe('closing, reopening and deleting a contract', () => {
  it('a closed contract leaves the active list and takes no work after its last day; reopening brings it back', () =>
    withRollback(async (tx) => {
      const owner = actorAs('owner');
      const { operationId } = await createClientWithContract(tx, owner, NEW);
      await closeContract(tx, owner, operationId, '2026-06-10');
      expect((await listOperations(tx)).some((o) => o.id === operationId)).toBe(false);
      expect((await listOperations(tx, { withClosed: true })).some((o) => o.id === operationId)).toBe(true);
      const op = await getOperation(tx, 'close_test');
      await expect(assertNotLocked(tx, op, '2026-06-10')).resolves.toBeUndefined();
      await expect(assertNotLocked(tx, op, '2026-06-11')).rejects.toMatchObject({ code: 'contract_closed' });
      await reopenContract(tx, owner, operationId);
      expect(await getOperation(tx, 'close_test')).toMatchObject({ active: true, endDate: null });
    }));

  it('only the owner closes, and not with a day in the future', () =>
    withRollback(async (tx) => {
      const { operationId } = await createClientWithContract(tx, actorAs('owner'), NEW);
      await expect(closeContract(tx, actorAs('finance'), operationId, '2026-06-10')).rejects.toThrow();
      await expect(closeContract(tx, actorAs('owner'), operationId, '2999-01-01')).rejects.toMatchObject({ code: 'invalid_date' });
    }));

  it('a client with no work is deleted with its contract, and the audit log keeps what was removed', () =>
    withRollback(async (tx) => {
      const owner = actorAs('owner');
      const { operationId, clientId } = await createClientWithContract(tx, owner, NEW);
      expect(await deleteContract(tx, owner, operationId)).toEqual({ operation: 'close_test', clientDeleted: true });
      expect(await tx.select().from(operations).where(eq(operations.id, operationId))).toHaveLength(0);
      expect(await tx.select().from(clients).where(eq(clients.id, clientId))).toHaveLength(0);
      const log = await tx.select().from(auditLog).where(eq(auditLog.recordId, operationId));
      expect(log.map((l) => l.action)).toContain('delete');
    }));

  it('a client with work can only be closed', () =>
    withRollback(async (tx) => {
      const tf = await getOperation(tx, 'tforce');
      await expect(deleteContract(tx, actorAs('owner'), tf.id)).rejects.toMatchObject({ code: 'contract_has_data' });
    }));
});
