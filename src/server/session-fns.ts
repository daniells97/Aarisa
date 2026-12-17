import { createServerFn } from '@tanstack/react-start';
import { getCookie, getRequestHeader, setCookie } from '@tanstack/react-start/server';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '~/db/client';
import { clients, operations, users } from '~/db/schema';
import { isLocale, localeFromHeader, type Locale } from '~/i18n';
import type { Role } from '~/domain/permissions';
import { audit } from './audit';
import { currentActor, devLoginEnabled } from './auth';
import { whatsappEnabled, isStaging } from './features';

export const LANG_COOKIE = 'aarisa_lang';

export interface SessionInfo {
  user: { name: string; role: Role } | null;
  locale: Locale;
  devLogin: boolean;
  /** WhatsApp is built but off until Aarisa turns it on. */
  whatsapp: boolean;
  /** The test copy of the portal: a banner says changes here don't touch the real operation. */
  staging: boolean;
  /** Client name per operation code, for screens. */
  clients: Record<string, string>;
  /** Active contracts, for the menu: each gets the screens its driver source needs. */
  operations: { code: string; name: string; driverSource: 'report_code' | 'daily_list'; payCycle: 'weekly' | 'biweekly'; cycleAnchor: string }[];
}

export const getSession = createServerFn({ method: 'GET' }).handler(async (): Promise<SessionInfo> => {
  const actor = await currentActor();
  const cookieLang = getCookie(LANG_COOKIE);
  const locale = actor?.locale ?? (isLocale(cookieLang) ? cookieLang : localeFromHeader(getRequestHeader('accept-language')));
  const clientRows = actor ? await db().select({ code: operations.code, name: clients.displayName, opName: operations.name, driverSource: operations.driverSource, active: operations.active, payCycle: operations.payCycle, cycleAnchor: operations.cycleAnchor })
    .from(operations).innerJoin(clients, eq(clients.id, operations.clientId)).orderBy(asc(operations.createdAt), asc(operations.code)) : [];
  return {
    user: actor ? { name: actor.name, role: actor.role } : null, locale, devLogin: devLoginEnabled(), whatsapp: whatsappEnabled(), staging: isStaging(),
    clients: Object.fromEntries(clientRows.map((c) => [c.code, c.name])),
    operations: clientRows.filter((c) => c.active).map((c) => ({ code: c.code, name: c.opName, driverSource: c.driverSource, payCycle: c.payCycle as 'weekly' | 'biweekly', cycleAnchor: c.cycleAnchor })),
  };
});

/** Changes the interface language; saved on the user when signed in. */
export const setLocale = createServerFn({ method: 'POST' })
  .validator(z.object({ locale: z.enum(['en', 'es']) }))
  .handler(async ({ data }) => {
    setCookie(LANG_COOKIE, data.locale, { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'lax' });
    const actor = await currentActor();
    if (actor?.userId) {
      await db().transaction(async (tx) => {
        const [before] = await tx.select().from(users).where(eq(users.id, actor.userId!));
        const [after] = await tx.update(users).set({ locale: data.locale, updatedAt: new Date() }).where(eq(users.id, actor.userId!)).returning();
        await audit(tx, { table: 'users', recordId: actor.userId!, action: 'update', before, after, userId: actor.userId, source: 'portal' });
      });
    }
    return { ok: true };
  });
