import { createFileRoute } from '@tanstack/react-router';
import { db } from '~/db/client';
import { can } from '~/domain/permissions';
import { currentActor } from '~/server/auth';
import { exportRun, resolve, frozenStatus } from '~/server/payroll';
import { paymentStatement } from '~/server/payment-statement';
import { paymentWorkbook } from '~/server/payment-xlsx';
import { ForbiddenError, UnauthorizedError } from '~/server/actor';
import { RuleError } from '~/server/errors';

// Downloads a payment. An approved payment is a complete Excel file (Dec 16 2026); `?person=d:<id>` gives one
// person's receipt. A payment not approved yet (or a run from before payments) keeps the short CSV.
// Permission is checked on the server (payroll.export).
export const Route = createFileRoute('/payroll-export/$runId')({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const actor = await currentActor();
        try {
          if (!actor) throw new UnauthorizedError();
          if (!can(actor.role, 'payroll.export')) throw new ForbiddenError('payroll.export');
          const person = new URL(request.url).searchParams.get('person');
          const out = await db().transaction(async (tx) => {
            const { run, payment } = await resolve(tx, params.runId);
            if (!payment || !frozenStatus(run)) {
              const f = await exportRun(tx, actor, params.runId);
              return { body: f.csv as string | Uint8Array<ArrayBuffer>, type: 'text/csv; charset=utf-8', name: f.fileName };
            }
            const s = await paymentStatement(tx, actor, params.runId);
            const only = person ? s.people.find((p) => p.key === person) : undefined;
            if (person && !only) throw new RuleError('not_found');
            const w = paymentWorkbook(s, actor.locale, only);
            return { body: new Uint8Array(w.file), type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', name: w.fileName };
          });
          return new Response(out.body, {
            headers: {
              'content-type': out.type,
              'content-disposition': `attachment; filename="${encodeURIComponent(out.name)}"; filename*=UTF-8''${encodeURIComponent(out.name)}`,
              'cache-control': 'no-store',
            },
          });
        } catch (e) {
          if (e instanceof UnauthorizedError) return new Response('Sign in required', { status: 401 });
          if (e instanceof ForbiddenError) return new Response('Not allowed', { status: 403 });
          if (e instanceof RuleError) return new Response('Not found', { status: 404 });
          throw e;
        }
      },
    },
  },
});
