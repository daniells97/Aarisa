import { useState } from 'react';
import { z } from 'zod';
import { Link, createFileRoute, useNavigate, useRouteContext } from '@tanstack/react-router';
import { useT } from '~/i18n';
import { addDays, todayLA } from '~/domain/dates';
import { getPending } from '~/server/tforce-fns';
import { Button, PageHead, Panel, RoutePlate, buttonClass, useFormat } from '~/ui';
import { ExceptionList } from '~/ui/TforceExceptions';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Pending differences of every week (client request, Dec 9 2026): review by day, month or any period, for one
 * client or all. Each difference is resolved here; approving payroll stays per week / pay period.
 */
export const Route = createFileRoute('/_app/reviews/pending')({
  validateSearch: z.object({ from: isoDate.optional(), to: isoDate.optional(), client: z.string().regex(/^[a-z0-9_]{1,40}$/).optional() }),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getPending({ data: { from: deps.from, to: deps.to, operation: deps.client } }),
  component: Pending,
});

function monthRange(offset: number) {
  const today = todayLA();
  const first = `${today.slice(0, 7)}-01`;
  const start = offset === 0 ? first : `${addDays(first, -1).slice(0, 7)}-01`;
  const nextFirst = offset === 0 ? `${addDays(first, 32).slice(0, 7)}-01` : first;
  return { from: start, to: addDays(nextFirst, -1) };
}

function Pending() {
  const t = useT();
  const f = useFormat();
  const data = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { session } = useRouteContext({ from: '/_app' });
  const [from, setFrom] = useState(search.from ?? '');
  const [to, setTo] = useState(search.to ?? '');
  const go = (s: { from?: string; to?: string; client?: string }) => navigate({ search: s });
  const thisMonth = monthRange(0), lastMonth = monthRange(-1);
  const which = !search.from && !search.to ? 'all'
    : search.from === thisMonth.from && search.to === thisMonth.to ? 'this'
      : search.from === lastMonth.from && search.to === lastMonth.to ? 'last' : 'range';
  const inRange = (d: string) => (!search.from || d >= search.from) && (!search.to || d <= search.to);
  const short = (d: string) => f.date(d, { month: 'short', day: 'numeric' });

  const weeks = data.lists.map((l) => {
    const open = l.week.exceptions.filter((e) => e.status === 'open' && inRange(e.date));
    return { ...l, open, count: open.filter((e) => !e.pairedWith || !open.some((x) => x.id === e.pairedWith)).length };
  }).filter((l) => l.open.length);
  const total = weeks.reduce((s, w) => s + w.count, 0) + data.reports.length;

  return (
    <>
      <PageHead title={t('pd.title')} lead={total ? t(total === 1 ? 'pd.leadOne' : 'pd.lead', { count: total }) : t('pd.leadNone')}
        actions={<Link to="/reviews" className={buttonClass('secondary')}>{t('pd.backToWeeks')}</Link>} />
      <Panel>
        <div className="panel-body stack" style={{ gap: 12 }}>
          <div className="row" style={{ alignItems: 'flex-end', gap: 12 }}>
            <div className="field">
              <label htmlFor="pd-client">{t('pd.client')}</label>
              <select id="pd-client" className="input" value={search.client ?? ''} onChange={(e) => go({ ...search, client: e.target.value || undefined })}>
                <option value="">{t('pd.allClients')}</option>
                {session.operations.map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
              </select>
            </div>
            <nav className="seg" aria-label={t('pd.period')}>
              <button type="button" aria-pressed={which === 'all'} onClick={() => go({ client: search.client })}>{t('pd.all')}</button>
              <button type="button" aria-pressed={which === 'this'} onClick={() => go({ ...thisMonth, client: search.client })}>{t('pd.thisMonth')}</button>
              <button type="button" aria-pressed={which === 'last'} onClick={() => go({ ...lastMonth, client: search.client })}>{t('pd.lastMonth')}</button>
            </nav>
          </div>
          <form className="row" style={{ alignItems: 'flex-end', gap: 12 }} onSubmit={(e) => { e.preventDefault(); go({ from: from || undefined, to: to || undefined, client: search.client }); }}>
            <div className="field"><label htmlFor="pd-from">{t('pd.from')}</label><input id="pd-from" type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
            <div className="field"><label htmlFor="pd-to">{t('pd.to')}</label><input id="pd-to" type="date" className="input" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></div>
            <Button type="submit" variant={which === 'range' ? 'primary' : 'secondary'}>{t('pd.applyRange')}</Button>
          </form>
        </div>
      </Panel>

      {total === 0 && <p className="notice notice-info" style={{ margin: 0 }}>{t('pd.none')}</p>}

      {weeks.map((w) => (
        <Panel key={`${w.code}-${w.start}`} title={t('pd.weekTitle', { client: w.name, start: short(w.start), end: short(addDays(w.start, 6)) })}
          aside={<Link to="/tforce/week/$weekId" params={{ weekId: w.start }} search={(w.op ? { op: w.op } : {}) as never} className={buttonClass('secondary', 'sm')}>{t('pd.openWeek')}</Link>}>
          <p className="panel-body muted" style={{ margin: 0, paddingBottom: 0 }}>{t(w.count === 1 ? 'pd.weekCountOne' : 'pd.weekCount', { count: w.count })}</p>
          <ExceptionList items={w.open} week={w.week} />
        </Panel>
      ))}

      {data.reports.length > 0 && (
        <Panel title={t('pd.codesTitle')}>
          <ul className="ex-list">
            {data.reports.map((r) => (
              <li key={`${r.code}-${r.driverCode}-${r.date}`} className="ex-card">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="row" style={{ gap: 8 }}><RoutePlate code={r.driverCode} /><strong>{t('pd.codeLine', { client: r.name, name: r.driverName || '—', day: short(r.date) })}</strong></span>
                  <Link to="/hovership/week/$weekId" params={{ weekId: r.start }} search={(r.op ? { op: r.op } : {}) as never} className={buttonClass('primary', 'sm')}>{t('pd.resolve')}</Link>
                </div>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </>
  );
}
