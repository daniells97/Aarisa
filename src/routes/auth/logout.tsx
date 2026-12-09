import { createFileRoute } from '@tanstack/react-router';
import { deleteCookie, getCookie } from '@tanstack/react-start/server';
import { eq } from 'drizzle-orm';
import { db } from '~/db/client';
import { users } from '~/db/schema';
import { discover, oidcConfig, publicUrl, toPublicLogin } from '~/server/oidc';
import { zitadelAdminConfig, zitadelLoginName } from '~/integrations/zitadel';
import { SESSION_COOKIE, ZITADEL_SESSION_DAYS, nowSec, unseal, type SessionPayload } from '~/server/session';

/**
 * Sign out of the portal and of the sign-in pages. The sign-in pages keep their session under Aarisa's
 * address (auth.aarisaconsulting.com), so the sign-out page is shown there too, and it is told which account
 * (logout_hint = the person's email) so it signs that one out and comes back, instead of asking which account.
 */
export const Route = createFileRoute('/auth/logout')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const session = unseal<SessionPayload>(getCookie(SESSION_COOKIE));
        deleteCookie(SESSION_COOKIE, { path: '/' });
        const url = new URL(request.url);
        const cfg = oidcConfig();
        let location = publicUrl('/login', url.toString());
        // Only after a recent email-and-password sign-in is there a session on the sign-in pages to close; otherwise
        // (fingerprint, or a session kept for days) their sign-out page finds no account and says so (Nov 30 2026).
        const signedInThere = session?.via === 'zitadel' && !!session.at && nowSec() - session.at < ZITADEL_SESSION_DAYS * 86400;
        if (cfg && signedInThere) {
          const doc = await discover(cfg).catch(() => null);
          if (doc?.end_session_endpoint) {
            const end = new URL(doc.end_session_endpoint);
            end.searchParams.set('client_id', cfg.clientId);
            end.searchParams.set('post_logout_redirect_uri', new URL('/login', cfg.redirectUri).toString());
            const [user] = session ? await db().select({ email: users.email, sub: users.zitadelSub }).from(users).where(eq(users.id, session.uid)) : [];
            const admin = zitadelAdminConfig();
            const hint = (admin && user ? await zitadelLoginName(admin, user.sub) : null) ?? user?.email;
            if (hint) end.searchParams.set('logout_hint', hint);
            location = end.toString();
            try {
              const res = await fetch(end, { redirect: 'manual' });
              const next = res.headers.get('location');
              if (res.status >= 300 && res.status < 400 && next) location = toPublicLogin(new URL(next, cfg.issuer).toString(), cfg.issuer);
            } catch { /* keep the usual redirect */ }
          }
        }
        return new Response(null, { status: 302, headers: { location } });
      },
    },
  },
});
