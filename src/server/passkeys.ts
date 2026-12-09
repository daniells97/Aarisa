import { and, desc, eq } from 'drizzle-orm';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransportFuture, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Tx } from '~/db/client';
import { userPasskeys, users } from '~/db/schema';
import { zitadelAdminConfig, zitadelUserActive } from '~/integrations/zitadel';
import type { Actor } from './actor';
import { audit } from './audit';
import { RuleError } from './errors';

// Fingerprint / face sign-in (passkeys) handled by the portal itself (client request, Nov 30 2026).
// Someone signs in once with email and password (Zitadel), then turns it on for that phone. After that the
// phone's fingerprint opens a portal session. The passkey belongs to the portal's address (rpID), so it works
// on portal.aarisaconsulting.com and, separately, on the test copy. Zitadel is still asked on every passkey
// sign-in whether the person is active there.

export interface RelyingParty { rpID: string; origin: string }

/** The portal's own address: APP_BASE_URL; in development the address the request came to (passkeys need a name, not 127.0.0.1). */
export function relyingParty(requestUrl: string): RelyingParty {
  const base = new URL((process.env.NODE_ENV === 'production' && process.env.APP_BASE_URL) || requestUrl);
  return { rpID: base.hostname, origin: base.origin };
}

export async function registrationOptions(tx: Tx, actor: Actor, rp: RelyingParty) {
  const [user] = await tx.select().from(users).where(eq(users.id, actor.userId!));
  if (!user) throw new RuleError('not_found');
  const existing = await tx.select({ credentialId: userPasskeys.credentialId, transports: userPasskeys.transports }).from(userPasskeys).where(eq(userPasskeys.userId, user.id));
  return generateRegistrationOptions({
    rpName: 'Aarisa',
    rpID: rp.rpID,
    userName: user.email,
    userDisplayName: user.name,
    userID: new TextEncoder().encode(user.id),
    attestationType: 'none',
    excludeCredentials: existing.map((c) => ({ id: c.credentialId, transports: (c.transports ?? undefined) as AuthenticatorTransportFuture[] | undefined })),
    // A passkey kept on the phone (discoverable), opened with fingerprint or face.
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
}

export async function savePasskey(tx: Tx, actor: Actor, rp: RelyingParty, challenge: string, response: RegistrationResponseJSON, deviceLabel: string | null) {
  const v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true })
    .catch(() => null);
  if (!v?.verified || !v.registrationInfo) throw new RuleError('passkey_failed');
  const c = v.registrationInfo.credential;
  const [row] = await tx.insert(userPasskeys).values({
    userId: actor.userId!,
    credentialId: c.id,
    publicKey: Buffer.from(c.publicKey).toString('base64url'),
    counter: c.counter,
    transports: c.transports ?? null,
    deviceLabel: deviceLabel?.slice(0, 80) || null,
  }).onConflictDoNothing().returning();
  if (!row) throw new RuleError('passkey_exists');
  await audit(tx, { table: 'user_passkeys', recordId: row.id, action: 'insert', after: { ...row, publicKey: undefined }, userId: actor.userId, source: 'portal' });
  return { id: row.id };
}

export function signInOptions(rp: RelyingParty) {
  // No list of keys: the phone offers the passkeys it has for this address.
  return generateAuthenticationOptions({ rpID: rp.rpID, userVerification: 'required' });
}

/** Checks the fingerprint answer and returns the portal user to sign in. */
export async function verifySignIn(tx: Tx, rp: RelyingParty, challenge: string, response: AuthenticationResponseJSON) {
  const [found] = await tx.select({ key: userPasskeys, user: users }).from(userPasskeys)
    .innerJoin(users, eq(users.id, userPasskeys.userId)).where(eq(userPasskeys.credentialId, response.id));
  if (!found) throw new RuleError('passkey_unknown');
  const { key, user } = found;
  const v = await verifyAuthenticationResponse({
    response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true,
    credential: { id: key.credentialId, publicKey: Buffer.from(key.publicKey, 'base64url'), counter: key.counter, transports: (key.transports ?? undefined) as AuthenticatorTransportFuture[] | undefined },
  }).catch(() => null);
  if (!v?.verified) throw new RuleError('passkey_failed');
  if (!user.active) throw new RuleError('inactive');
  // Still active in Zitadel (someone blocked there can't get in with an old passkey). Development users have no Zitadel account.
  const cfg = zitadelAdminConfig();
  if (cfg && !user.zitadelSub.startsWith('dev:') && !(await zitadelUserActive(cfg, user.zitadelSub))) throw new RuleError('inactive');
  await tx.update(userPasskeys).set({ counter: v.authenticationInfo.newCounter, lastUsedAt: new Date() }).where(eq(userPasskeys.id, key.id));
  return user;
}

export async function myPasskeys(tx: Tx, actor: Actor) {
  return tx.select({ id: userPasskeys.id, deviceLabel: userPasskeys.deviceLabel, createdAt: userPasskeys.createdAt, lastUsedAt: userPasskeys.lastUsedAt })
    .from(userPasskeys).where(eq(userPasskeys.userId, actor.userId!)).orderBy(desc(userPasskeys.createdAt));
}

export async function removePasskey(tx: Tx, actor: Actor, id: string) {
  const [row] = await tx.delete(userPasskeys).where(and(eq(userPasskeys.id, id), eq(userPasskeys.userId, actor.userId!))).returning();
  if (!row) throw new RuleError('not_found');
  await audit(tx, { table: 'user_passkeys', recordId: row.id, action: 'delete', before: { ...row, publicKey: undefined }, userId: actor.userId, source: 'portal' });
}
