import { createServerFn } from '@tanstack/react-start';
import { deleteCookie, getCookie, getRequestUrl, setCookie } from '@tanstack/react-start/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { z } from 'zod';
import { db } from '~/db/client';
import { read, run, type Result } from './fn';
import { RuleError } from './errors';
import { myPasskeys, registrationOptions, relyingParty, removePasskey, savePasskey, signInOptions, verifySignIn } from './passkeys';
import { SESSION_COOKIE, cookieOptions, nowSec, seal, sessionTtl, unseal } from './session';

// The fingerprint challenge lives five minutes in a signed cookie, for the one browser that asked for it.
const CHALLENGE_COOKIE = 'aarisa_pk';
const CHALLENGE_TTL = 300;
const rp = () => relyingParty(getRequestUrl().toString());
const keepChallenge = (challenge: string, kind: 'register' | 'signin') => setCookie(CHALLENGE_COOKIE, seal({ challenge, kind }, CHALLENGE_TTL), cookieOptions(CHALLENGE_TTL));
function takeChallenge(kind: 'register' | 'signin') {
  const c = unseal<{ challenge: string; kind: string }>(getCookie(CHALLENGE_COOKIE));
  deleteCookie(CHALLENGE_COOKIE, { path: '/' });
  if (!c || c.kind !== kind) throw new RuleError('passkey_expired');
  return c.challenge;
}
// The browser's answer, as JSON text: checked by the library; only its size and outer shape are checked here.
const credential = z.string().max(20000).transform((text, ctx) => {
  try {
    const v = JSON.parse(text) as { id?: unknown; type?: unknown; response?: unknown };
    if (typeof v.id === 'string' && v.type === 'public-key' && v.response && typeof v.response === 'object') return v;
  } catch { /* fall through */ }
  ctx.addIssue({ code: 'custom', message: 'bad credential' });
  return z.NEVER;
});

export const passkeyRegisterStart = createServerFn({ method: 'POST' })
  .handler(() => run('payroll.view', async (tx, actor) => {
    const options = await registrationOptions(tx, actor, rp());
    keepChallenge(options.challenge, 'register');
    return JSON.stringify(options); // the browser library reads it back as is
  }));

export const passkeyRegisterFinish = createServerFn({ method: 'POST' })
  .validator(z.object({ response: credential, deviceLabel: z.string().max(200).nullable() }))
  .handler(({ data }) => run('payroll.view', (tx, actor) =>
    savePasskey(tx, actor, rp(), takeChallenge('register'), data.response as unknown as RegistrationResponseJSON, data.deviceLabel)));

export const myPasskeyList = createServerFn({ method: 'GET' })
  .handler(() => read('payroll.view', (tx, actor) => myPasskeys(tx, actor)));

export const removeMyPasskey = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.string().uuid() }))
  .handler(({ data }) => run('payroll.view', (tx, actor) => removePasskey(tx, actor, data.id)));

// Sign-in (no session yet).
export const passkeySignInStart = createServerFn({ method: 'POST' })
  .handler(async () => {
    const options = await signInOptions(rp());
    keepChallenge(options.challenge, 'signin');
    return JSON.stringify(options); // the browser library reads it back as is
  });

export const passkeySignIn = createServerFn({ method: 'POST' })
  .validator(z.object({ response: credential, remember: z.boolean().optional() }))
  .handler(async ({ data }): Promise<Result<null>> => {
    try {
      const challenge = takeChallenge('signin');
      const user = await db().transaction((tx) => verifySignIn(tx, rp(), challenge, data.response as unknown as AuthenticationResponseJSON));
      const ttl = sessionTtl(data.remember);
      setCookie(SESSION_COOKIE, seal({ uid: user.id, via: 'passkey', at: nowSec() }, ttl), cookieOptions(ttl));
      return { ok: true, value: null };
    } catch (e) {
      if (e instanceof RuleError) return { ok: false, code: e.code };
      console.error('passkey sign-in failed', e);
      return { ok: false, code: 'passkey_failed' };
    }
  });
