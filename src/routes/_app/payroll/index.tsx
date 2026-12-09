import { useState } from 'react';
import { Link, createFileRoute } from '@tanstack/react-router';
import { PaymentForm } from '~/ui/PaymentForm';
import { useT } from '~/i18n';
import { getRuns } from '~/server/payroll-fns';
import { Button, PageHead, Panel, Pill, WarningDiamond, useFormat } from '~/ui';
import { blockerText, rangeText, statusTone } from '~/ui/payroll-text';
import { useClientName } from '~/ui/ClientNames';

export const Route = createFileRoute('/_app/payroll/')({
  loader: () => getRuns(),
  component: PayrollList,
});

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
