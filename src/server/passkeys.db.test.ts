import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLog, userPasskeys, users } from '~/db/schema';
import { actorAs, driverNamed, withRollback } from '../../tests/helpers/db';
import { myPasskeys, registrationOptions, relyingParty, removePasskey, signInOptions, verifySignIn } from './passkeys';
import { addDriverNote, addLoan, dayNotesLoans } from './driver-ledger';
import { todayLA } from '~/domain/dates';

type Tx = Parameters<Parameters<typeof withRollback>[0]>[0];
async function person(tx: Tx, sub: string) {
  const [u] = await tx.insert(users).values({ zitadelSub: sub, name: `P ${sub}`, email: `${sub}@test.com`, role: 'dispatcher' }).returning();
  return { user: u!, actor: { ...actorAs('dispatcher'), userId: u!.id } };
}

describe('fingerprint sign-in (passkeys)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it("belongs to the portal's own address: APP_BASE_URL in production, the request's address in development", () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_BASE_URL', 'https://portal.aarisaconsulting.com/');
    expect(relyingParty('http://10.0.0.5:3000/_server')).toEqual({ rpID: 'portal.aarisaconsulting.com', origin: 'https://portal.aarisaconsulting.com' });
    vi.stubEnv('NODE_ENV', 'development');
    expect(relyingParty('http://localhost:3100/_server')).toEqual({ rpID: 'localhost', origin: 'http://localhost:3100' });
  });

  it('registration asks for fingerprint/face and skips the phones already set; each person sees and removes only their own', () =>
    withRollback(async (tx) => {
      const a = await person(tx, 'test:pk-a');
      const b = await person(tx, 'test:pk-b');
      const rp = { rpID: 'localhost', origin: 'http://localhost:3100' };
      const [key] = await tx.insert(userPasskeys).values({ userId: a.user.id, credentialId: 'cred-a', publicKey: 'AAAA', deviceLabel: 'iPhone' }).returning();
      const opts = await registrationOptions(tx, a.actor, rp);
      expect(opts.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' });
      expect(opts.excludeCredentials?.map((c) => c.id)).toEqual(['cred-a']);
      expect((await signInOptions(rp)).userVerification).toBe('required');
      expect(await myPasskeys(tx, b.actor)).toEqual([]);
      await expect(removePasskey(tx, b.actor, key!.id)).rejects.toMatchObject({ code: 'not_found' });
      await removePasskey(tx, a.actor, key!.id);
      expect(await myPasskeys(tx, a.actor)).toEqual([]);
      const trail = await tx.select().from(auditLog).where(eq(auditLog.recordId, key!.id));
      expect(trail.map((t) => t.action)).toEqual(['delete']);
      expect(JSON.stringify(trail[0]!.before)).not.toContain('AAAA'); // the key itself isn't copied to the log
    }));

  it('an unknown passkey or a bad answer signs nobody in', () =>
    withRollback(async (tx) => {
      const a = await person(tx, 'test:pk-c');
      await tx.insert(userPasskeys).values({ userId: a.user.id, credentialId: 'cred-c', publicKey: 'AAAA' });
      const rp = { rpID: 'localhost', origin: 'http://localhost:3100' };
      const answer = (id: string) => ({ id, rawId: id, type: 'public-key' as const, clientExtensionResults: {}, response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' } });
      await expect(verifySignIn(tx, rp, 'challenge', answer('nope'))).rejects.toMatchObject({ code: 'passkey_unknown' });
      await expect(verifySignIn(tx, rp, 'challenge', answer('cred-c'))).rejects.toMatchObject({ code: 'passkey_failed' });
    }));
});

describe("Today's drivers: the day's notes and loans", () => {
  it('lists the notes written and the loans given that day, with the person', () =>
    withRollback(async (tx) => {
      const owner = actorAs('owner');
      const robert = await driverNamed(tx, 'Robert Arteaga');
      const today = todayLA();
      await addDriverNote(tx, owner, { driverId: robert.id, body: 'Owes the uniform' });
      await addLoan(tx, owner, { driverId: robert.id, kind: 'advance', amountCents: 2500, givenOn: today, note: 'Gas' });
      await addLoan(tx, owner, { driverId: robert.id, kind: 'loan', amountCents: 9900, givenOn: '2026-01-02', note: null });
      const log = await dayNotesLoans(tx, actorAs('viewer'), today);
      expect(log.notes).toEqual([expect.objectContaining({ name: 'Robert Arteaga', body: 'Owes the uniform', resolved: false })]);
      expect(log.loans).toEqual([expect.objectContaining({ name: 'Robert Arteaga', kind: 'advance', amountCents: 2500, note: 'Gas' })]);
      expect((await dayNotesLoans(tx, owner, '2026-01-03')).loans).toEqual([]);
    }));
});

describe('"Keep me signed in on this device"', () => {
  it('lasts 30 days instead of 12 hours', async () => {
    const { sessionTtl } = await import('./session');
    expect(sessionTtl(true)).toBe(30 * 24 * 3600);
    expect(sessionTtl(false)).toBe(12 * 3600);
    expect(sessionTtl(undefined)).toBe(12 * 3600);
  });
});
