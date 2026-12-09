import { useEffect, useState } from 'react';
import { z } from 'zod';
import { Link, createFileRoute, useNavigate, useRouteContext } from '@tanstack/react-router';
import { useT } from '~/i18n';
import { addDays, todayLA } from '~/domain/dates';
import { getPending } from '~/server/tforce-fns';
import { PageHead, Panel, RoutePlate, buttonClass, useFormat } from '~/ui';
import { ReviewPeriod } from '~/ui/ReviewPeriod';
import { ApproveDays } from '~/ui/ApproveDays';
import { ReviewTabs } from '~/ui/ReviewTabs';
import { useReportUpload } from '~/ui/ReportUpload';
import { can } from '~/domain/permissions';
import { Dialog } from '~/ui/Dialog';
import { ExceptionList } from '~/ui/TforceExceptions';
import { CorrectionSection, EditMark } from '~/ui/ReportRecord';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Pending differences of every week (client request, Dec 9 2026): review by day, month or any period, for one
 * client or all. Each difference is resolved here; approving payroll stays per week / pay period.
 */
export const Route = createFileRoute('/_app/reviews/pending')({
  validateSearch: z.object({ from: isoDate.optional(), to: isoDate.optional(), client: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(), only: z.boolean().optional() }),
  loaderDeps: ({ search }) => ({ from: search.from, to: search.to, client: search.client }),
  // With dates, one client at a time, as in the week view (the first client when none is chosen).
  loader: ({ deps, context }) => getPending({ data: { from: deps.from, to: deps.to,
    operation: deps.client ?? (deps.from && deps.to ? context.session.operations[0]?.code : undefined) } }),
  component: Pending,
});

function Pending() {
  const t = useT();
  const f = useFormat();
  const data = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { session, user } = useRouteContext({ from: '/_app' });
  const go = (s: { from?: string; to?: string; client?: string; only?: boolean }) => navigate({ search: { ...s, only: s.only || undefined } });
  const dated = !!(search.from && search.to);
  // Same structure as the week view (client request, Dec 9 2026): one client at a time, with its tabs.
  const client = session.operations.find((o) => o.code === search.client) ?? (dated || search.client ? session.operations[0] : undefined);
  const mode = 'range';
  const inRange = (d: string) => (!search.from || d >= search.from) && (!search.to || d <= search.to);
  const short = (d: string) => f.date(d, { month: 'short', day: 'numeric' });
  const upload = useReportUpload({ operation: client?.code ?? session.operations[0]?.code ?? 'tforce', name: client?.name ?? '', kind: client?.driverSource === 'report_code' ? 'report_code' : 'daily_list' });
  const canImport = can(user.role, 'reports.import') && !!client;

  const weeks = data.lists.map((l) => {
    const open = l.week.exceptions.filter((e) => e.status === 'open' && inRange(e.date));
    return { ...l, open, count: open.filter((e) => !e.pairedWith || !open.some((x) => x.id === e.pairedWith)).length };
  }).filter((l) => l.open.length);
  const total = weeks.reduce((s, w) => s + w.count, 0) + data.reports.length;
  const rangeText = !dated ? null
    : search.from === search.to ? f.date(search.from!, { weekday: 'long', day: 'numeric', month: 'long' })
      : `${f.date(search.from!, { day: 'numeric', month: 'long' })} – ${f.date(search.to!, { day: 'numeric', month: 'long' })}`;
  const count = total ? t(total === 1 ? 'pd.leadOne' : 'pd.lead', { count: total }) : t('pd.leadNone');

  return (
    <>
      <PageHead stacked title={dated ? t('nav.reviews') : t('pd.title')}
        lead={rangeText && client ? `${t('pd.leadRange', { range: rangeText, client: client.name })} ${count}` : count}
        actions={(canImport || (dated && client)) ? <div className="row review-actions">
          {canImport && upload.button()}
          {dated && client && <ApproveDays operation={client.code} from={search.from!} to={search.to!} version={data} />}
        </div> : undefined} />
      {dated && client && <ReviewTabs start={search.from!} version={data} range={{ from: search.from!, to: search.to!, client: client.code }} />}
      {client && <ReviewPeriod key={`${search.from}-${search.to}-${client.code}`} client={client.code} mode={mode} from={search.from ?? todayLA()} to={search.to} />}
      {!dated && (
        <div className="row" style={{ gap: 16, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="field">
            <label htmlFor="pd-client">{t('pd.client')}</label>
            <select id="pd-client" className="input" value={search.client ?? ''} onChange={(e) => go({ ...search, client: e.target.value || undefined })}>
              <option value="">{t('pd.allClients')}</option>
              {session.operations.map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
            </select>
          </div>
        </div>
      )}
      {dated && (
        <label className="row" style={{ gap: 8, minHeight: 44, margin: 0 }}>
          <input type="checkbox" checked={!!search.only} onChange={(e) => go({ ...search, only: e.target.checked })} />{t('pd.onlyPending')}
        </label>
      )}
      {upload.view}

      {data.tooLong && <p className="notice" style={{ margin: 0 }}>{t('pd.tooLong')}</p>}
      {!search.only && data.ranges.map((r) => <RangeGrid key={r.code} range={r} from={search.from!} to={search.to!} />)}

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
  const [open, setDetail] = useState<{ route: string; date: string; week: WeekData; flagged: boolean } | null>(null);
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const rows = new Map<string, { route: string; names: Set<string>; many: number; cells: Map<string, { n: number | null; flag: boolean; mark: 'corrected' | 'removed' | null; week: WeekData }> }>();
  for (const w of range.weeks) {
    for (const g of w.grid) {
      const row = rows.get(g.route) ?? { route: g.route, names: new Set<string>(), many: 0, cells: new Map() };
      w.days.forEach((d, i) => {
        if (d < from || d > to) return;
        row.cells.set(d, { n: g.cells[i] ?? null, flag: !!g.flags[i], mark: g.marks[i] ?? null, week: w });
        if (g.cells[i] != null && g.dayDrivers[i]) row.names.add(g.dayDrivers[i]!);
      });
      rows.set(g.route, row);
    }
  }
  const list = [...rows.values()].filter((r) => [...r.cells.values()].some((c) => c.n != null || c.flag || c.mark)).sort((a, b) => a.route.localeCompare(b.route));
  const totalOf = (r: (typeof list)[number]) => [...r.cells.values()].reduce((s, c) => s + (c.n ?? 0), 0);
  const dayTotal = (d: string) => list.reduce((s, r) => s + (r.cells.get(d)?.n ?? 0), 0);
  // The open cell reads its week from the latest data, so a solved exception leaves the window (Dec 9 2026).
  const detail = open ? { ...open, week: rows.get(open.route)?.cells.get(open.date)?.week ?? open.week } : null;
  const here = detail ? detail.week.exceptions.filter((e) => e.status === 'open' && e.route === detail.route && e.date === detail.date) : [];
  const shown = detail ? here.flatMap((e) => (e.pairedWith ? detail.week.exceptions.filter((x) => x.id === e.pairedWith) : [e])) : [];
  useEffect(() => { if (open?.flagged && shown.length === 0) setDetail(null); }, [open, shown.length]);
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
                {dates.map((d) => { const ok = range.weeks.some((w) => w.approved.includes(d)); return <th key={d} scope="col" className="cell date-head"><span>{ok && <span className="ok-mark" aria-hidden="true">✓ </span>}{f.date(d, { weekday: 'short' })}</span><span>{f.date(d, { day: 'numeric', month: 'short' })}</span>{ok && <span className="visually-hidden">{t('ad.approvedMark')}</span>}</th>; })}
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
                      <td key={d} className={`cell${c?.n == null ? ' empty' : ''}${c?.flag ? ' flag' : ''}${c?.mark ? ' edited' : ''}`}>
                        {c && (c.flag || c.mark || (c.week.canCorrect && c.n != null))
                          ? <button type="button" className={`cell-btn${c.flag ? '' : ' plain'}`} title={t(c.flag ? 'wk.cellHint' : 'wk.cellEditHint')} onClick={() => setDetail({ route: r.route, date: d, week: c.week, flagged: c.flag })}>{c.n == null ? '–' : f.number(c.n)}<EditMark kind={c.mark} />{c.flag && <span className="visually-hidden"> ({t('wk.flagged')}. {t('wk.cellHint')})</span>}</button>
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
          <div className="stack" style={{ gap: 16 }}>
            {shown.length > 0 && <ExceptionList items={shown} week={detail.week} />}
            <CorrectionSection key={`${detail.route}-${detail.date}`} behindLink={detail.flagged} refTo={{ operation: detail.week.operation.code, date: detail.date, route: detail.route }} />
          </div>
        </Dialog>
      )}
    </Panel>
  );
}
