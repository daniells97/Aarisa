import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { db } from '~/db/client';
import { translate, type MessageKey } from '~/i18n';
import { currentActor } from '~/server/auth';
import { can } from '~/domain/permissions';
import { ForbiddenError, UnauthorizedError } from '~/server/actor';
import { RuleError } from '~/server/errors';
import { loadPayrollDetail } from '~/server/payroll-detail';
import { xlsx } from '~/server/xlsx';
import { serviceLabel } from '~/ui/service-label';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const query = z.object({ from: isoDate, to: isoDate, client: z.string().regex(/^[a-z0-9_]{1,40}$/).optional() });

// Payroll by driver as an Excel file (client request, Dec 9 2026): the same dates and client as the screen.
// Sheets: by driver (with totals), day by day, extra jobs, loans and advances, payments. Money in dollars.
// Same permission as the old payroll file (payroll.export: not dispatchers); driver pay only, no client rates or profit.
export const Route = createFileRoute('/payroll-detail-export')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const actor = await currentActor();
        try {
          if (!actor) throw new UnauthorizedError();
          if (!can(actor.role, 'payroll.export')) throw new ForbiddenError('payroll.export');
          const q = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
          if (!q.success || q.data.to < q.data.from) return new Response('Bad request', { status: 400 });
          const { from, to, client } = q.data;
          const d = await db().transaction((tx) => loadPayrollDetail(tx, actor, { from, to, operation: client }));
          const t = (k: MessageKey, v?: Record<string, string | number>) => translate(actor.locale, k, v);
          const $ = (c: number) => c / 100;
          const cl = (c: string) => d.clientNames[c] ?? c;
          const st = (s: 'not_approved' | 'approved' | 'in_payment' | 'paid') => t(`pdt.st.${s}` as MessageKey);
          const T = d.totals;
          const file = xlsx([
            {
              name: t('px.byDriver'),
              header: [t('px.driver'), t('pdt.client'), t('pdt.c.days'), t('pdt.c.units'), t('pdt.f.work'), t('pdt.f.bonus'), t('pdt.f.extras'), t('pdt.f.gross'),
                t('pdt.f.repaid'), t('pdt.net'), t('pdt.st.paid'), t('pdt.st.approved'), t('pdt.st.not_approved'), t('pdt.c.state'), t('px.stillOwes')],
              rows: [
                ...d.people.map((p) => [
                  p.contractor ? `${p.name} (${t('pdt.contractor')})` : p.name, p.clients.map(cl).join(', '), p.routeDays, p.units,
                  $(p.workCents), $(p.bonusCents), $(p.extraCents), $(p.grossCents), p.repaidCents ? $(-p.repaidCents) : 0, $(p.netCents),
                  $(p.paidCents), $(p.approvedCents), $(p.notApprovedCents), st(p.state), p.loans ? $(p.loans.owedCents) : 0,
                ]),
                [t('px.total'), '', T.routeDays, T.units, $(T.workCents), $(T.bonusCents), $(T.extraCents), $(T.grossCents), T.repaidCents ? $(-T.repaidCents) : 0, $(T.netCents),
                  $(T.paidCents), $(T.approvedCents), $(T.notApprovedCents), '', $(T.owedCents)],
              ],
            },
            {
              name: t('pdt.days'),
              header: [t('pdt.c.date'), t('px.driver'), t('pdt.c.client'), t('pdt.c.route'), t('pdt.c.units'), t('pdt.c.pay'), t('pdt.c.bonus'), t('px.dayTotal'), t('pdt.c.state'), t('px.noRate')],
              rows: d.people.flatMap((p) => p.days.map((x) => ({ p, x })))
                .sort((a, b) => a.x.date.localeCompare(b.x.date) || a.p.name.localeCompare(b.p.name))
                .map(({ p, x }) => [x.date, p.name, cl(x.client), x.route ?? '', x.units, $(x.workCents), $(x.bonusCents), $(x.workCents + x.bonusCents), st(x.state), x.missingRate ? t('px.yes') : '']),
            },
            {
              name: t('pdt.extras'),
              header: [t('pdt.c.date'), t('px.driver'), t('pdt.c.client'), t('pdt.c.job'), t('px.order'), t('px.note'), t('pdt.c.pay'), t('pdt.c.state')],
              rows: d.people.flatMap((p) => p.extras.map((x) => ({ p, x })))
                .sort((a, b) => a.x.date.localeCompare(b.x.date) || a.p.name.localeCompare(b.p.name))
                .map(({ p, x }) => [x.date, p.name, cl(x.client), serviceLabel({ name: x.service, nameEs: x.serviceEs }, actor.locale), x.order ?? '', x.note ?? '', $(x.payCents), st(x.state)]),
            },
            {
              name: t('pdt.loans'),
              header: [t('px.driver'), t('pdt.c.kind'), t('pdt.c.given'), t('pdt.c.amount'), t('pdt.c.repaidHere'), t('pdt.c.left'), t('px.note')],
              rows: d.people.flatMap((p) => (p.loans?.items ?? []).map((l) => [
                p.name, t(`pdt.kind.${l.kind}` as MessageKey), l.givenOn, $(l.amountCents), $(l.repaidInRangeCents), $(Math.max(0, l.balanceCents)), l.note ?? '',
              ])),
            },
            {
              name: t('px.payments'),
              header: [t('pdt.client'), t('pdt.from'), t('pdt.to'), t('pdt.c.state'), t('pdt.c.amount'), t('px.approvedBy'), t('px.approvedAt'), t('px.paidAt')],
              rows: d.payments.flatMap((p) => [
                ...p.done.map((x) => [cl(p.operation), x.start, x.end, t(x.status === 'paid' ? 'pa.paid' : 'pa.approved'), $(x.payCents), x.by ?? '', x.at?.slice(0, 10) ?? '', x.paidAt?.slice(0, 10) ?? '']),
                ...(p.unpaidDays ? [[cl(p.operation), from, to, t('px.toApprove'), $(p.unpaidCents), '', '', '']] : []),
              ]),
            },
          ]);
          const name = `${t('px.fileName')}-${client ?? t('px.all')}-${from}${from === to ? '' : `_${to}`}.xlsx`;
          return new Response(new Uint8Array(file), {
            headers: {
              'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'content-disposition': `attachment; filename="${name}"`,
              'cache-control': 'no-store',
            },
          });
        } catch (e) {
          if (e instanceof UnauthorizedError) return new Response('Sign in required', { status: 401 });
          if (e instanceof ForbiddenError) return new Response('Not allowed', { status: 403 });
          if (e instanceof RuleError) return new Response('Bad request', { status: 400 });
          throw e;
        }
      },
    },
  },
});
