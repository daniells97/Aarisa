import { useState } from 'react';
import { z } from 'zod';
import { Link, createFileRoute, useNavigate, useRouteContext } from '@tanstack/react-router';
import { useT } from '~/i18n';
import { addDays, todayLA } from '~/domain/dates';
import { getPending } from '~/server/tforce-fns';
import { Button, PageHead, Panel, RoutePlate, buttonClass, useFormat } from '~/ui';
import { Dialog } from '~/ui/Dialog';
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
  const [oneDay, setOneDay] = useState(search.from && search.from === search.to ? search.from : '');
  const yesterday = addDays(todayLA(), -1);
  const go = (s: { from?: string; to?: string; client?: string }) => navigate({ search: s });
  const thisMonth = monthRange(0), lastMonth = monthRange(-1);
  const which = !search.from && !search.to ? 'all'
    : search.from === thisMonth.from && search.to === thisMonth.to ? 'this'
      : search.from === lastMonth.from && search.to === lastMonth.to ? 'last'
        : search.from === yesterday && search.to === yesterday ? 'yesterday'
          : search.from && search.from === search.to ? 'day' : 'range';
  const pickDay = (d: string) => { setOneDay(d); setFrom(d); setTo(d); go({ from: d, to: d, client: search.client }); };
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
              <button type="button" aria-pressed={which === 'yesterday'} onClick={() => pickDay(yesterday)}>{t('pd.yesterday')}</button>
              <button type="button" aria-pressed={which === 'this'} onClick={() => go({ ...thisMonth, client: search.client })}>{t('pd.thisMonth')}</button>
              <button type="button" aria-pressed={which === 'last'} onClick={() => go({ ...lastMonth, client: search.client })}>{t('pd.lastMonth')}</button>
            </nav>
          </div>
          <div className="row" style={{ alignItems: 'flex-end', gap: 12 }}>
            <div className="field"><label htmlFor="pd-day">{t('pd.oneDay')}</label><input id="pd-day" type="date" className="input" value={oneDay} onChange={(e) => { if (e.target.value) pickDay(e.target.value); else setOneDay(''); }} /></div>
            {which === 'day' && search.from && <strong style={{ paddingBottom: 10 }}>{t('pd.showingDay', { day: f.date(search.from, { weekday: 'long', day: 'numeric', month: 'long' }) })}</strong>}
          </div>
          <form className="row" style={{ alignItems: 'flex-end', gap: 12 }} onSubmit={(e) => { e.preventDefault(); setOneDay(from && from === to ? from : ''); go({ from: from || undefined, to: to || undefined, client: search.client }); }}>
            <div className="field"><label htmlFor="pd-from">{t('pd.from')}</label><input id="pd-from" type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
            <div className="field"><label htmlFor="pd-to">{t('pd.to')}</label><input id="pd-to" type="date" className="input" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></div>
            <Button type="submit" variant={which === 'range' ? 'primary' : 'secondary'}>{t('pd.applyRange')}</Button>
          </form>
        </div>
      </Panel>

      {!(search.from && search.to) && <p className="notice notice-info" style={{ margin: 0 }}>{t('pd.hint')}</p>}
      {data.tooLong && <p className="notice" style={{ margin: 0 }}>{t('pd.tooLong')}</p>}
      {data.ranges.map((r) => <RangeGrid key={r.code} range={r} from={search.from!} to={search.to!} />)}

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

type PendingData = Awaited<ReturnType<typeof getPending>>;
type RangeData = PendingData['ranges'][number];
type WeekData = RangeData['weeks'][number];

/** The pieces grid for any dates (one day, two weeks…), one column per date, built from the weeks it spans. */
function RangeGrid({ range, from, to }: { range: RangeData; from: string; to: string }) {
  const t = useT();
  const f = useFormat();
  const [detail, setDetail] = useState<{ route: string; date: string; week: WeekData } | null>(null);
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const rows = new Map<string, { route: string; names: Set<string>; many: number; cells: Map<string, { n: number | null; flag: boolean; week: WeekData }> }>();
  for (const w of range.weeks) {
    for (const g of w.grid) {
      const row = rows.get(g.route) ?? { route: g.route, names: new Set<string>(), many: 0, cells: new Map() };
      w.days.forEach((d, i) => {
        if (d < from || d > to) return;
        row.cells.set(d, { n: g.cells[i] ?? null, flag: !!g.flags[i], week: w });
        if (g.cells[i] != null && g.dayDrivers[i]) row.names.add(g.dayDrivers[i]!);
      });
      rows.set(g.route, row);
    }
  }
  const list = [...rows.values()].filter((r) => [...r.cells.values()].some((c) => c.n != null || c.flag)).sort((a, b) => a.route.localeCompare(b.route));
  const totalOf = (r: (typeof list)[number]) => [...r.cells.values()].reduce((s, c) => s + (c.n ?? 0), 0);
  const dayTotal = (d: string) => list.reduce((s, r) => s + (r.cells.get(d)?.n ?? 0), 0);
  const here = detail ? detail.week.exceptions.filter((e) => e.status === 'open' && e.route === detail.route && e.date === detail.date) : [];
  const shown = detail ? here.flatMap((e) => (e.pairedWith ? detail.week.exceptions.filter((x) => x.id === e.pairedWith) : [e])) : [];
  const title = from === to
    ? t('pd.gridDay', { client: range.name, day: f.date(from, { weekday: 'long', day: 'numeric', month: 'long' }) })
    : t('pd.gridRange', { client: range.name, start: f.date(from, { day: 'numeric', month: 'short' }), end: f.date(to, { day: 'numeric', month: 'short' }) });
  return (
    <Panel title={title} aside={<span className="row muted" style={{ gap: 6, fontSize: 13.5 }}><span className="legend-flag" aria-hidden="true" />{t('wk.gridLegend')}</span>}>
      {list.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('pd.noReport')}</p> : (
        <div className="table-wrap">
          <table className="grid-table">
            <caption className="visually-hidden">{title}</caption>
            <thead>
              <tr>
                <th scope="col">{t('wk.route')}</th><th scope="col">{t('wk.driver')}</th>
                {dates.map((d) => <th key={d} scope="col" className="cell date-head"><span>{f.date(d, { weekday: 'short' })}</span><span>{f.date(d, { day: 'numeric', month: 'short' })}</span></th>)}
                <th scope="col" className="cell">{t('pd.total')}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((r) => (
                <tr key={r.route}>
                  <th scope="row" style={{ fontWeight: 400 }}><RoutePlate code={r.route} size="sm" /></th>
                  <td>{r.names.size === 1 ? [...r.names][0] : r.names.size > 1 ? t('wk.twoDrivers', { n: r.names.size }) : '–'}</td>
                  {dates.map((d) => {
                    const c = r.cells.get(d);
                    return (
                      <td key={d} className={`cell${c?.n == null ? ' empty' : ''}${c?.flag ? ' flag' : ''}`}>
                        {c?.flag
                          ? <button type="button" className="cell-btn" title={t('wk.cellHint')} onClick={() => setDetail({ route: r.route, date: d, week: c.week })}>{c.n == null ? '–' : f.number(c.n)}<span className="visually-hidden"> ({t('wk.flagged')}. {t('wk.cellHint')})</span></button>
                          : c?.n == null ? '–' : f.number(c.n)}
                      </td>
                    );
                  })}
                  <td className="cell"><strong>{f.number(totalOf(r))}</strong></td>
                </tr>
              ))}
              <tr className="total-row">
                <th scope="row">{t('wk.total')}</th><td />
                {dates.map((d) => <td key={d} className="cell">{f.number(dayTotal(d))}</td>)}
                <td className="cell">{f.number(list.reduce((s, r) => s + totalOf(r), 0))}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      {detail && (
        <Dialog open onClose={() => setDetail(null)} title={t('wk.cellTitle', { route: detail.route, day: f.date(detail.date, { weekday: 'long', month: 'long', day: 'numeric' }) })}>
          {shown.length ? <ExceptionList items={shown} week={detail.week} /> : <p style={{ margin: 0 }}>{t('wk.cellNone')}</p>}
        </Dialog>
      )}
    </Panel>
  );
}
