import { useState } from 'react';
import { Link, createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { todayLA, weekStart, addDays } from '~/domain/dates';
import { PayrollDetail } from '~/ui/PayrollDetail';
import { PaymentForm } from '~/ui/PaymentForm';
import { useT } from '~/i18n';
import { getPayrollDetail, getRuns } from '~/server/payroll-fns';
import { Button, PageHead, Panel, Pill, WarningDiamond, useFormat } from '~/ui';
import { blockerText, rangeText, statusTone } from '~/ui/payroll-text';
import { useClientName } from '~/ui/ClientNames';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const search = z.object({
  show: z.enum(['payments']).optional(),
  from: isoDate.optional(), to: isoDate.optional(),
  client: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(),
});

/** The dates on screen: the ones chosen, or this week. */
function datesOf(s: z.infer<typeof search>) {
  const w = weekStart(todayLA());
  const from = s.from ?? (s.to ? s.to : w);
  const to = s.to ?? (s.from ? s.from : addDays(w, 6));
  return to < from ? { from: to, to: from } : { from, to };
}

// Two tabs (client request, Dec 9 2026): payroll by driver for any dates and clients, and the payments.
export const Route = createFileRoute('/_app/payroll/')({
  validateSearch: search,
  loaderDeps: ({ search: s }) => s,
  loader: async ({ deps }) => {
    const d = datesOf(deps);
    const [runs, detail] = await Promise.all([
      getRuns(),
      deps.show === 'payments' ? null : getPayrollDetail({ data: { ...d, operation: deps.client } }),
    ]);
    return { ...runs, detail };
  },
  component: PayrollPage,
});

function PayrollPage() {
  const t = useT();
  const s = Route.useSearch();
  const data = Route.useLoaderData();
  const tab = s.show === 'payments' ? 'payments' : 'detail';
  return (
    <>
      {tab === 'payments' ? <PayrollList /> : <PageHead title={t('pay.title')} lead={t('pdt.lead')} />}
      {tab === 'detail' && <Tabs tab={tab} />}
      {tab === 'detail' && data.detail && <PayrollDetail data={data.detail} operations={data.operations} client={s.client ?? 'all'} />}
    </>
  );
}

function Tabs({ tab }: { tab: 'detail' | 'payments' }) {
  const t = useT();
  return (
    <nav className="tabs hist-tabs" aria-label={t('pdt.tabs')}>
      <Link to="/payroll" search={(p: Record<string, unknown>) => ({ ...p, show: undefined }) as never} aria-current={tab === 'detail' ? 'page' : undefined}
        activeOptions={{ includeSearch: true, explicitUndefined: true }}>{t('pdt.tab.detail')}</Link>
      <Link to="/payroll" search={(p: Record<string, unknown>) => ({ ...p, show: 'payments' }) as never} aria-current={tab === 'payments' ? 'page' : undefined}
        activeOptions={{ includeSearch: true, explicitUndefined: true }}>{t('pdt.tab.payments')}</Link>
    </nav>
  );
}

function PayrollList() {
  const t = useT();
  const opName = useClientName();
  const f = useFormat();
  const { runs, operations, canCreate } = Route.useLoaderData();
  const [creating, setCreating] = useState(false);
  const open = runs.filter((r) => r.status !== 'approved' && r.status !== 'paid');
  const closed = runs.filter((r) => r.status === 'approved' || r.status === 'paid');
  const list = (items: typeof runs) => items.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('pay.none')}</p> : (
    <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {items.map((r) => {
        const range = rangeText(r.period, t, f);
        const earlier = r.paidDays.first && r.paidDays.first < r.period.start;
        return (
          <li key={r.runId} className="run-row">
            <div style={{ flex: 1, minWidth: 200 }}>
              <Link to="/payroll/$runId" params={{ runId: r.runId }} aria-label={t('pay.open.run', { range })} className="run-link">
                <strong>{opName(r.operation)}</strong> <span className="muted">{range}</span>
              </Link>
              {!r.legacy && <span className="sub">{t('pay.daysPaid', { count: r.paidDays.count })}{earlier ? ` · ${t('pay.fromEarlier', { date: f.date(r.paidDays.first!, { month: 'short', day: 'numeric' }) })}` : ''}</span>}
              {r.blockers.length > 0 && r.status === 'draft' && (
                <span className="sub row" style={{ gap: 6 }}><WarningDiamond size={16} />{blockerText(r.blockers[0]!, t, f)}</span>
              )}
              {r.paidAt && <span className="sub">{t('pay.paidOn', { date: f.dateTime(r.paidAt) })}</span>}
            </div>
            <Pill tone={statusTone[r.status]}>{t(`pay.status.${r.status}`)}</Pill>
            <span className="num" style={{ minWidth: 110, textAlign: 'right', fontWeight: 600 }}>{f.money(r.payCents)}</span>
          </li>
        );
      })}
    </ul>
  );
  return (
    <>
      <PageHead title={t('pay.title')} lead={t('pay.lead')}
        actions={canCreate && <Button variant="primary" onClick={() => setCreating(true)}>{t('pm.create')}</Button>} />
      <Tabs tab="payments" />
      {creating && <PaymentForm operations={operations} onClose={() => setCreating(false)} />}
      <Panel title={t('pay.toPayTitle')} id="to-pay">
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {operations.map((o) => (
            <li key={o.code} className="run-row">
              <div style={{ flex: 1, minWidth: 200 }}>
                <strong>{o.name}</strong>
                <span className="sub">{o.unpaid
                  ? t('pm.unpaid', { count: o.unpaid.count, range: rangeText({ start: o.unpaid.first, end: o.unpaid.last }, t, f) })
                  : t('pm.noneApproved')}</span>
              </div>
              {o.openRunId && <Link to="/payroll/$runId" params={{ runId: o.openRunId }}>{t('pm.openIt')}</Link>}
            </li>
          ))}
        </ul>
        <p className="panel-body muted" style={{ margin: 0, fontSize: 14 }}>{t('pay.approveWhere')}</p>
      </Panel>
      <Panel title={t('pay.open')} id="open">
        {list(open)}
      </Panel>
      <Panel title={t('pay.closed')} id="closed">{list(closed)}</Panel>
    </>
  );
}
