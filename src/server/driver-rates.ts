import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { operations, rateAgreements, rates, serviceTiers, serviceTypes, users } from '~/db/schema';
import { can } from '~/domain/permissions';
import { assertCan, type Actor } from './actor';
import { audit } from './audit';
import { RuleError } from './errors';
import { rateRows } from './ops';
import { driverProfiles } from './people';

// A driver's own rate (Dec 14 2026): Aarisa negotiates a rate with one driver (Adrian $2.40 while the rest earn
// $2.25). Rule 2 holds: a special rate is never changed, a new one starts on a date. Payroll already reads it
// first (rateFor); a driver without one is paid the general rate. Driver pay only: no client money here.

/** What a driver earns per unit of each service the reports bring: the general rate and the driver's own, with history. */
export async function loadDriverRates(tx: Tx, actor: Actor, driverId: string, today: string) {
  assertCan(actor, 'payroll.view');
  const [person] = await driverProfiles(tx, today, [driverId]);
  if (!person) throw new RuleError('not_found');
  const ops = await tx.select({ id: operations.id, name: operations.name }).from(operations).orderBy(asc(operations.createdAt));
  const services = (await tx.select().from(serviceTypes).where(and(eq(serviceTypes.fromReport, true), eq(serviceTypes.active, true))))
    .sort((a, b) => ops.findIndex((o) => o.id === a.operationId) - ops.findIndex((o) => o.id === b.operationId) || a.name.localeCompare(b.name));
  const tiers = services.length ? await tx.select().from(serviceTiers).where(and(inArray(serviceTiers.serviceTypeId, services.map((s) => s.id)), eq(serviceTiers.active, true))).orderBy(asc(serviceTiers.sortOrder)) : [];
  const rows = (await rateRows(tx, services.map((s) => s.id))).filter((r) => r.side === 'payee');
  const own = rows.filter((r) => r.payeeId === person.payeeId);
  const info = own.length ? new Map((await tx.select({ id: rates.id, reason: rateAgreements.reason, by: users.name, at: rateAgreements.createdAt })
    .from(rates).innerJoin(rateAgreements, eq(rateAgreements.id, rates.agreementId)).leftJoin(users, eq(users.id, rateAgreements.createdBy))
    .where(inArray(rates.id, own.map((r) => r.id)))).map((r) => [r.id, r])) : new Map();
  const latest = <T extends { effectiveFrom: string }>(xs: T[]) => xs.filter((x) => x.effectiveFrom <= today).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0] ?? null;

  const lines = services.flatMap((s) => {
    const its = tiers.filter((t) => t.serviceTypeId === s.id);
    return (its.length ? its.map((t) => ({ id: t.id, name: t.name })) : [null]).map((tier) => {
      const mine = own.filter((r) => r.serviceTypeId === s.id && r.tierId === (tier?.id ?? null)).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
      const general = latest(rows.filter((r) => !r.payeeId && r.serviceTypeId === s.id && r.tierId === (tier?.id ?? null)));
      const current = latest(mine);
      return {
        key: `${s.id}|${tier?.id ?? ''}`, serviceTypeId: s.id, tierId: tier?.id ?? null,
        client: ops.find((o) => o.id === s.operationId)?.name ?? '', service: s.name, serviceEs: s.nameEs, tier: tier?.name ?? null, unit: s.unit,
        generalCents: general?.rateCents ?? null,
        ownCents: current?.rateCents ?? null, ownFrom: current?.effectiveFrom ?? null,
        history: mine.map((r) => {
          const x = info.get(r.id);
          return { from: r.effectiveFrom, cents: r.rateCents, reason: x?.reason ?? null, by: x?.by ?? null, future: r.effectiveFrom > today };
        }),
      };
    });
  });
  return { lines, canEdit: can(actor.role, 'setup.edit') };
}

/** A new rate for one driver from a date: the owner's, with the reason (it is what was negotiated). */
export async function addDriverRate(tx: Tx, actor: Actor, input: { driverId: string; serviceTypeId: string; tierId: string | null; rateCents: number; effectiveFrom: string; reason: string }) {
  assertCan(actor, 'setup.edit');
  const reason = input.reason.trim();
  if (!reason) throw new RuleError('reason_required');
  if (!Number.isInteger(input.rateCents) || input.rateCents < 0) throw new RuleError('invalid_amount');
  const [person] = await driverProfiles(tx, input.effectiveFrom, [input.driverId]);
  if (!person) throw new RuleError('not_found');
  const [service] = await tx.select().from(serviceTypes).where(eq(serviceTypes.id, input.serviceTypeId));
  if (!service || !service.fromReport) throw new RuleError('unknown_service');
  const tiers = await tx.select().from(serviceTiers).where(eq(serviceTiers.serviceTypeId, service.id));
  if (tiers.some((t) => t.active) && !input.tierId) throw new RuleError('tier_required');
  if (input.tierId && !tiers.some((t) => t.id === input.tierId && t.active)) throw new RuleError('tier_not_allowed');
  const mine = (await rateRows(tx, [service.id])).filter((r) => r.side === 'payee' && r.payeeId === person.payeeId && r.tierId === input.tierId);
  if (mine.some((r) => r.effectiveFrom === input.effectiveFrom)) throw new RuleError('rate_exists_on_date');
  const inForce = mine.filter((r) => r.effectiveFrom <= input.effectiveFrom).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  if (inForce?.rateCents === input.rateCents) throw new RuleError('rate_unchanged');

  const [agreement] = await tx.insert(rateAgreements).values({
    operationId: service.operationId, side: 'payee', effectiveFrom: input.effectiveFrom, reason, createdBy: actor.userId,
  }).returning();
  const [row] = await tx.insert(rates).values({
    agreementId: agreement!.id, side: 'payee', effectiveFrom: input.effectiveFrom, serviceTypeId: service.id, tierId: input.tierId,
    payeeId: person.payeeId, rateCents: input.rateCents,
  }).returning();
  await audit(tx, [
    { table: 'rate_agreements', recordId: agreement!.id, action: 'insert', after: agreement, userId: actor.userId, source: actor.source },
    { table: 'rates', recordId: row!.id, action: 'insert', after: row, userId: actor.userId, source: actor.source },
  ]);
  return row!;
}
