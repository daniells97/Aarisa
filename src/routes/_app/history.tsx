import { Link, createFileRoute, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { useLocale, useT } from '~/i18n';
import { serviceLabel } from '~/ui/service-label';
import { addDays, todayLA } from '~/domain/dates';
import { MAX_RANGE_DAYS, historyRange, rangeTooLong, type HistoryPeriod } from '~/domain/history-range';
import { getHistory } from '~/server/history-fns';
import { Figures, Icon, PageHead, Panel, Pill, RoutePlate, SelectField, TextField, buttonClass, useFormat } from '~/ui';
import { useClientName } from '~/ui/ClientNames';
import { useState } from 'react';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const search = z.object({
  period: z.enum(['day', 'week', 'month', 'range']).optional(),
  date: isoDate.optional(), from: isoDate.optional(), to: isoDate.optional(),
  op: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(), driver: z.string().uuid().optional(), code: z.string().uuid().optional(),
});
type Search = z.infer<typeof search>;

function rangeOf(s: Search) {
  const r = historyRange(s.period ?? 'week', s.date ?? todayLA(), s.from, s.to);
  // A range over a year is cut to the year that ends on its last day.
  return rangeTooLong(r.from, r.to) ? { from: addDays(r.to, -(MAX_RANGE_DAYS - 1)), to: r.to, cut: true } : { ...r, cut: false };
}

/** A day's status in the history, as chosen in Daily operations. */
const DAY_LABEL = { confirmed: 'td.status.confirmed', proposed: 'td.statusToConfirm', off: 'td.status.off', no_driver: 'td.status.no_driver' } as const;
const DAY_TONE = { confirmed: 'ok', proposed: 'waiting', off: 'bad', no_driver: 'warn' } as const;

// "Day by day" sorts by any column (client request, Dec 3 2026); tapping the same title again reverses it.
type DayKey = 'date' | 'contract' | 'code' | 'person' | 'routes' | 'pieces' | 'status';
const DAY_KEYS: DayKey[] = ['date', 'contract', 'code', 'person', 'routes', 'pieces', 'status'];
/** Lines of Day by day shown before "See more". */
const FEW_DAYS = 10;
/** Extra jobs, loans and notes shown before "See all". */
const FEW_ITEMS = 5;
const STATUS_ORDER = { confirmed: 0, proposed: 1, no_driver: 2, off: 3 } as const;

function DaySortTh({ label, k, sort, choose, right }: { label: string; k: DayKey; sort: { key: DayKey; desc: boolean }; choose: (k: DayKey) => void; right?: boolean }) {
  const on = sort.key === k;
  return (
    <th scope="col" className={right ? 'r' : undefined} aria-sort={on ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className={on ? 'th-sort on' : 'th-sort'} onClick={() => choose(k)}>
        {label}<span aria-hidden="true" className="th-arrow">{on ? (sort.desc ? '↓' : '↑') : '↕'}</span>
      </button>
    </th>
  );
}

export const Route = createFileRoute('/_app/history')({
  validateSearch: search,
  loaderDeps: ({ search: s }) => s,
  loader: ({ deps }) => {
    const r = rangeOf(deps);
    return getHistory({ data: { from: r.from, to: r.to, operation: deps.op, driverId: deps.driver, routeId: deps.code } });
  },
  component: HistoryPage,
});

function HistoryPage() {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  const locale = useLocale();
  const data = Route.useLoaderData();
  const s = Route.useSearch();
  const [daySort, setDaySort] = useState<{ key: DayKey; desc: boolean }>({ key: 'date', desc: false });
  const [personView, setPersonView] = useState<'summary' | 'grid'>('summary');
  const [allDays, setAllDays] = useState(false);
  // Extra jobs, loans and notes: the latest few, "See all" opens the rest (Dec 8 2026).
  const [openList, setOpenList] = useState<Record<string, boolean>>({});
  const few = <T,>(k: string, xs: T[]) => (openList[k] ? xs : xs.slice(0, FEW_ITEMS));
  const more = (k: string, total: number) => total > FEW_ITEMS && (
    <div className="panel-body" style={{ paddingTop: 12 }}>
      <button type="button" className={buttonClass('secondary', 'sm')} aria-expanded={!!openList[k]} onClick={() => setOpenList((o) => ({ ...o, [k]: !o[k] }))}>
        {openList[k] ? t('hi.daysLess') : t('hi.daysMore', { count: total })}
      </button>
    </div>
  );
  const chooseDay = (k: DayKey) => setDaySort((x) => (x.key === k ? { key: k, desc: !x.desc } : { key: k, desc: k === 'pieces' }));
  const navigate = useNavigate({ from: '/history' });
  const period: HistoryPeriod = s.period ?? 'week';
  const date = s.date ?? todayLA();
  const range = rangeOf(s);
  const go = (patch: Partial<Search>) => navigate({ search: (prev) => ({ ...prev, ...patch }) });
  const step = (k: number) => {
    if (period === 'day') return go({ date: addDays(date, k) });
    if (period === 'week') return go({ date: addDays(date, 7 * k) });
    if (period === 'month') return go({ date: addDays(`${date.slice(0, 7)}-15`, 30 * k) });
  };
  const rangeLabel = range.from === range.to ? f.date(range.from, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    : `${f.date(range.from)} – ${f.date(range.to)}`;
  const shortDay = (d: string) => f.date(d, { weekday: 'short', month: 'short', day: 'numeric' });
  const onePersonOneDay = !!s.driver && range.from === range.to;
  // Empty values (no code, no person, no pieces) always go last, whichever way the column runs.
  const dayValue = (r: (typeof data.rows)[number], k: DayKey): string | number | null => {
    switch (k) {
      case 'date': return r.date;
      case 'contract': return clientName(r.operation);
      case 'code': return r.driverCode;
      case 'person': return r.name ?? r.rawName ?? null;
      case 'routes': return r.sortCodes[0] ?? null;
      case 'pieces': return r.pieces;
      case 'status': return STATUS_ORDER[r.status];
    }
  };
  const dayRows = [...data.rows].sort((a, b) => {
    const x = dayValue(a, daySort.key), y = dayValue(b, daySort.key);
    if (x == null || y == null) return x == null && y == null ? a.date.localeCompare(b.date) : x == null ? 1 : -1;
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), locale, { numeric: true, sensitivity: 'base' });
    return (daySort.desc ? -c : c) || a.date.localeCompare(b.date);
  });
  const dayLabels: Record<DayKey, string> = { date: t('hi.date'), contract: t('hi.contract'), code: t('td.route'), person: t('hi.person'), routes: t('hi.routes'), pieces: t('hi.pieces'), status: t('td.status') };
  // A long period shows the first lines; "See more" opens the rest, so extra jobs, loans and notes stay close (Dec 8 2026).
  const shownDays = allDays ? dayRows : dayRows.slice(0, FEW_DAYS);

  return (
    <>
      <PageHead title={t('hi.title')} lead={t('hi.lead')} />

      <Panel>
        <div className="panel-body stack" style={{ paddingTop: 20 }}>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <nav className="seg" aria-label={t('hi.period')}>
              {(['day', 'week', 'month', 'range'] as const).map((p) => (
                <Link key={p} to="/history" search={(prev) => ({ ...prev, period: p })} aria-current={period === p ? 'page' : undefined}>{t(`hi.p.${p}`)}</Link>
              ))}
            </nav>
            {period === 'range' ? (
              <>
                <TextField label={t('hi.from')} type="date" value={s.from ?? range.from} onChange={(e) => e.target.value && go({ from: e.target.value })} />
                <TextField label={t('hi.to')} type="date" value={s.to ?? range.to} onChange={(e) => e.target.value && go({ to: e.target.value })} />
              </>
            ) : (
              <div className="week-nav">
                <button type="button" className="icon-btn" onClick={() => step(-1)} aria-label={t('hi.prev')}><Icon name="chevronLeft" width={18} height={18} /></button>
                {period === 'month'
                  ? <input className="input" type="month" aria-label={t('hi.p.month')} value={date.slice(0, 7)} onChange={(e) => e.target.value && go({ date: `${e.target.value}-01` })} />
                  : <input className="input" type="date" aria-label={t(period === 'day' ? 'hi.p.day' : 'hi.p.week')} value={date} onChange={(e) => e.target.value && go({ date: e.target.value })} />}
                <button type="button" className="icon-btn" onClick={() => step(1)} aria-label={t('hi.next')}><Icon name="chevronRight" width={18} height={18} /></button>
              </div>
            )}
          </div>
          <div className="grid-3">
            <SelectField label={t('hi.contract')} value={s.op ?? ''} onChange={(e) => go({ op: e.target.value || undefined, code: undefined })}>
              <option value="">{t('hi.all')}</option>
              {data.options.operations.map((o) => <option key={o.code} value={o.code}>{clientName(o.code)}</option>)}
            </SelectField>
            <SelectField label={t('hi.person')} value={s.driver ?? ''} onChange={(e) => go({ driver: e.target.value || undefined })}>
              <option value="">{t('hi.everyone')}</option>
              {data.options.people.map((p) => <option key={p.id} value={p.id}>{p.name}{p.active ? '' : ` (${t('pill.inactive')})`}</option>)}
            </SelectField>
            {(!s.op || data.options.operations.find((o) => o.code === s.op)?.driverSource === 'daily_list') && (
              <SelectField label={s.op ? t('hi.driverCodeOf', { client: clientName(s.op) }) : t('hi.driverCode')} value={s.code ?? ''} onChange={(e) => go({ code: e.target.value || undefined })}>
                <option value="">{t('hi.all')}</option>
                {data.options.driverCodes.filter((c) => !s.op || c.operation === s.op).map((c) => <option key={c.id} value={c.id}>{c.code}{s.op || data.options.operations.filter((o) => o.driverSource === 'daily_list').length < 2 ? '' : ` · ${clientName(c.operation)}`}</option>)}
              </SelectField>
            )}
          </div>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <p className="muted" style={{ margin: 0 }}>{rangeLabel}{range.cut ? ` · ${t('hi.cut', { days: MAX_RANGE_DAYS })}` : ''}</p>
            {(data.rows.length > 0 || data.extraJobs.length > 0 || data.loans.length > 0 || data.notes.length > 0) && (
              <a className={buttonClass()} title={t('hi.downloadHint')} download
                href={`/history-export?${new URLSearchParams({ from: range.from, to: range.to, ...(s.op ? { op: s.op } : {}), ...(s.driver ? { driver: s.driver } : {}), ...(s.code ? { code: s.code } : {}) })}`}>
                <Icon name="file" width={18} height={18} />{t('hi.download')}
              </a>
            )}
          </div>
        </div>
      </Panel>

      <Panel>
        <Figures items={[
          { label: t('hi.days'), value: f.number(data.totals.days) },
          { label: t('hi.people'), value: f.number(data.totals.people) },
          { label: t('hi.pieces'), value: f.number(data.totals.pieces), note: t('hi.piecesNote') },
        ]} />
      </Panel>

      {data.pay && <PayPanel pay={data.pay} />}

      {!s.driver && data.byPerson.length > 0 && (
        <Panel title={t('hi.byPerson')} id="by-person"
          aside={
            <div className="seg" role="group" aria-label={t('hi.personView')}>
              <button type="button" aria-pressed={personView === 'summary'} onClick={() => setPersonView('summary')}>{t('hi.viewSummary')}</button>
              <button type="button" aria-pressed={personView === 'grid'} onClick={() => setPersonView('grid')}>{t('hi.viewGrid')}</button>
            </div>
          }>
          {personView === 'grid' ? <PersonGrid people={data.byPerson} from={data.from} to={data.to} /> : <>
          <div className="table-wrap desktop-only">
            <table>
              <thead><tr><th scope="col">{t('hi.person')}</th><th scope="col" className="r">{t('hi.days')}</th><th scope="col" className="r">{t('hi.pieces')}</th><th scope="col">{t('hi.driverCodes')}</th><th scope="col">{t('hi.routes')}</th></tr></thead>
              <tbody>
                {data.byPerson.map((p) => (
                  <tr key={p.key}>
                    <td>{p.driverId ? <Link to="/history" search={(prev) => ({ ...prev, driver: p.driverId! })}><strong>{p.name}</strong></Link> : <strong>{p.name}</strong>}</td>
                    <td className="r num">{p.days}</td>
                    <td className="r num">{f.number(p.pieces)}</td>
                    <td><span className="row" style={{ gap: 4 }}>{p.driverCodes.map((c) => <RoutePlate key={c} code={c} size="sm" />)}</span></td>
                    <td className="muted">{p.sortCodes.slice(0, 6).map((x) => (x.days > 1 ? `${x.code} ×${x.days}` : x.code)).join(', ')}{p.sortCodes.length > 6 ? '…' : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="hist-cards phone-only">
            {data.byPerson.map((p) => (
              <li key={p.key}>
                <div className="hist-card-top">
                  {p.driverId ? <Link to="/history" search={(prev) => ({ ...prev, driver: p.driverId! })}><strong>{p.name}</strong></Link> : <strong>{p.name}</strong>}
                  <span className="num">{t('hi.piecesUnit', { n: f.number(p.pieces) })}</span>
                </div>
                <span className="muted">{t('hi.days')}: {p.days}</span>
                {p.driverCodes.length > 0 && <span className="row" style={{ gap: 4 }}>{p.driverCodes.map((c) => <RoutePlate key={c} code={c} size="sm" />)}</span>}
                {p.sortCodes.length > 0 && <span className="muted">{t('hi.routes')}: {p.sortCodes.slice(0, 8).map((x) => (x.days > 1 ? `${x.code} ×${x.days}` : x.code)).join(', ')}{p.sortCodes.length > 8 ? '…' : ''}</span>}
              </li>
            ))}
          </ul>
          </>}
        </Panel>
      )}

      <Panel title={onePersonOneDay ? t('hi.routesThatDay') : t('hi.detail')} id="detail">
        {data.rows.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.none')}</p> : (
          <>
          <div className="table-wrap desktop-only">
            <table>
              <thead><tr>{DAY_KEYS.map((k) => <DaySortTh key={k} k={k} label={dayLabels[k]} sort={daySort} choose={chooseDay} right={k === 'pieces'} />)}</tr></thead>
              <tbody>
                {shownDays.map((r) => (
                  <tr key={r.id}>
                    <td className="num">{f.date(r.date, { weekday: 'short', month: 'short', day: 'numeric' })}</td>
                    <td>{clientName(r.operation)}</td>
                    <td>{r.driverCode ? <RoutePlate code={r.driverCode} size="sm" /> : <span className="muted">–</span>}</td>
                    <td>{r.name ?? (r.rawName ? `“${r.rawName}”` : <span className="muted">{t('td.noDriver')}</span>)}{r.company && r.driverId && <> <Pill tone="contractor">{r.company}</Pill></>}</td>
                    <td>{r.sortCodes.length ? <span className="sort-codes">{r.sortCodes.map((c) => <span key={c} className="sort-chip">{c}</span>)}</span> : <span className="muted">–</span>}</td>
                    <td className="r num">{r.pieces == null ? <span className="muted">–</span> : f.number(r.pieces)}</td>
                    <td><Pill tone={DAY_TONE[r.status]}>{t(DAY_LABEL[r.status])}</Pill></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="panel-body phone-only" style={{ paddingBottom: 0 }}>
            <label className="sort-select">
              <span>{t('sort.by')}</span>
              <select className="input" value={`${daySort.key}:${daySort.desc ? 'desc' : 'asc'}`} onChange={(e) => { const [k, d] = e.target.value.split(':'); setDaySort({ key: k as DayKey, desc: d === 'desc' }); }}>
                {DAY_KEYS.flatMap((k) => [
                  <option key={`${k}:asc`} value={`${k}:asc`}>{dayLabels[k]} ↑</option>,
                  <option key={`${k}:desc`} value={`${k}:desc`}>{dayLabels[k]} ↓</option>,
                ])}
              </select>
            </label>
          </div>
          <ul className="hist-cards phone-only">
            {shownDays.map((r) => (
              <li key={r.id}>
                <div className="hist-card-top">
                  <span className="muted num">{shortDay(r.date)} · {clientName(r.operation)}</span>
                  <Pill tone={DAY_TONE[r.status]}>{t(DAY_LABEL[r.status])}</Pill>
                </div>
                {r.pieces != null && <span className="num muted">{t('hi.piecesUnit', { n: f.number(r.pieces) })}</span>}
                <span className="row" style={{ gap: 8 }}>
                  {r.driverCode && <RoutePlate code={r.driverCode} size="sm" />}
                  <strong>{r.name ?? (r.rawName ? `“${r.rawName}”` : t('td.noDriver'))}</strong>
                  {r.company && r.driverId && <Pill tone="contractor">{r.company}</Pill>}
                </span>
                {r.sortCodes.length > 0 && <span className="sort-codes">{r.sortCodes.map((c) => <span key={c} className="sort-chip">{c}</span>)}</span>}
              </li>
            ))}
          </ul>
          </>
        )}
        {dayRows.length > FEW_DAYS && (
          <div className="panel-body" style={{ paddingTop: 12 }}>
            <button type="button" className={buttonClass('secondary', 'sm')} aria-expanded={allDays} onClick={() => setAllDays((v) => !v)}>
              {allDays ? t('hi.daysLess') : t('hi.daysMore', { count: dayRows.length })}
            </button>
          </div>
        )}
        {data.truncated && <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.truncated')}</p>}
      </Panel>

      <Panel title={t('hi.extraJobs')} id="extra-jobs">
        {data.extraJobs.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.noExtra')}</p> : (
          <>
          <div className="table-wrap desktop-only">
            <table>
              <thead><tr><th scope="col">{t('hi.date')}</th><th scope="col">{t('hi.contract')}</th><th scope="col">{t('hi.person')}</th><th scope="col">{t('hi.service')}</th><th scope="col">{t('hi.order')}</th><th scope="col">{t('hi.note')}</th><th scope="col" className="r">{t('hi.driverPay')}</th></tr></thead>
              <tbody>
                {few('jobs', data.extraJobs.slice().reverse()).map((j) => (
                  <tr key={j.id}>
                    <td className="num">{f.date(j.date, { weekday: 'short', month: 'short', day: 'numeric' })}</td>
                    <td>{clientName(j.operation)}</td>
                    <td>{j.name}</td>
                    <td>{serviceLabel(j.service, locale)}{j.nearRoute && <span className="sub">{t('hi.nearRoute')} {j.nearRoute}</span>}</td>
                    <td>{j.orderNumber ?? <span className="muted">–</span>}</td>
                    <td className="muted">{j.note ?? '–'}</td>
                    <td className="r num">{j.driverPay == null ? <span className="muted">–</span> : f.money(j.driverPay)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="hist-cards phone-only">
            {few('jobs', data.extraJobs.slice().reverse()).map((j) => (
              <li key={j.id}>
                <div className="hist-card-top">
                  <span className="muted num">{shortDay(j.date)} · {clientName(j.operation)}</span>
                  {j.driverPay != null && <span className="num">{f.money(j.driverPay)}</span>}
                </div>
                <strong>{j.name}</strong>
                <span>{serviceLabel(j.service, locale)}{j.nearRoute ? ` · ${t('hi.nearRoute')} ${j.nearRoute}` : ''}</span>
                {(j.orderNumber || j.note) && <span className="muted">{[j.orderNumber && `${t('hi.order')} ${j.orderNumber}`, j.note].filter(Boolean).join(' · ')}</span>}
              </li>
            ))}
          </ul>
          </>
        )}
        {more('jobs', data.extraJobs.length)}
      </Panel>

      <Panel title={t('hi.loans')} id="loans">
        {data.loans.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.noLoans')}</p> : (
          <>
          <div className="table-wrap desktop-only">
            <table>
              <thead><tr><th scope="col">{t('hi.date')}</th><th scope="col">{t('hi.person')}</th><th scope="col">{t('hi.type')}</th><th scope="col">{t('hi.note')}</th><th scope="col" className="r">{t('hi.amount')}</th></tr></thead>
              <tbody>
                {few('loans', data.loans.slice().reverse()).map((l) => (
                  <tr key={l.id}>
                    <td className="num">{f.date(l.date, { weekday: 'short', month: 'short', day: 'numeric' })}</td>
                    <td>{l.name}</td>
                    <td>{t(`df.kind.${l.kind}`)}</td>
                    <td className="muted">{l.note ?? '–'}</td>
                    <td className="r num">{l.amount == null ? <span className="muted">–</span> : f.money(l.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="hist-cards phone-only">
            {few('loans', data.loans.slice().reverse()).map((l) => (
              <li key={l.id}>
                <div className="hist-card-top">
                  <span className="muted num">{shortDay(l.date)} · {t(`df.kind.${l.kind}`)}</span>
                  {l.amount != null && <span className="num">{f.money(l.amount)}</span>}
                </div>
                <strong>{l.name}</strong>
                {l.note && <span className="muted">{l.note}</span>}
              </li>
            ))}
          </ul>
          </>
        )}
        {more('loans', data.loans.length)}
      </Panel>

      <Panel title={t('hi.notes')} id="notes">
        {data.notes.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.noNotes')}</p> : (
          <>
          <div className="table-wrap desktop-only">
            <table>
              <thead><tr><th scope="col">{t('hi.date')}</th><th scope="col">{t('hi.person')}</th><th scope="col">{t('hi.note')}</th><th scope="col">{t('hi.by')}</th><th scope="col">{t('hi.state')}</th></tr></thead>
              <tbody>
                {few('notes', data.notes.slice().reverse()).map((n) => (
                  <tr key={n.id}>
                    <td className="num">{f.date(n.date, { weekday: 'short', month: 'short', day: 'numeric' })}</td>
                    <td>{n.name}</td>
                    <td>{n.body}</td>
                    <td className="muted">{n.author ?? '–'}</td>
                    <td>{n.resolved ? <Pill tone="muted">{t('hi.resolved')}</Pill> : <Pill tone="waiting">{t('hi.open')}</Pill>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="hist-cards phone-only">
            {few('notes', data.notes.slice().reverse()).map((n) => (
              <li key={n.id}>
                <div className="hist-card-top">
                  <span className="muted num">{shortDay(n.date)}</span>
                  {n.resolved ? <Pill tone="muted">{t('hi.resolved')}</Pill> : <Pill tone="waiting">{t('hi.open')}</Pill>}
                </div>
                <strong>{n.name}</strong>
                <span>{n.body}</span>
                {n.author && <span className="muted">{t('hi.by')}: {n.author}</span>}
              </li>
            ))}
          </ul>
          </>
        )}
        {more('notes', data.notes.length)}
      </Panel>
    </>
  );
}

/** Longest period the person-by-day grid shows: past two months a column a day is too many to read. */
const GRID_MAX_DAYS = 62;

type GridPerson = { key: string; driverId: string | null; name: string; days: number; pieces: number; byDay: Record<string, { code: string | null; operation: string; pieces: number | null; status: string }[]> };

/**
 * People by day (client request, Dec 8 2026): one row a person, one column a day of the period, each cell the
 * driver code and pieces of that day; didn't run in red, to confirm in blue. Name column stays while scrolling.
 */
function PersonGrid({ people, from, to }: { people: GridPerson[]; from: string; to: string }) {
  const t = useT();
  const f = useFormat();
  const days: string[] = [];
  for (let d = from; d <= to && days.length <= GRID_MAX_DAYS; d = addDays(d, 1)) days.push(d);
  if (days.length > GRID_MAX_DAYS) return <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.gridTooLong')}</p>;
  const longPeriod = days.length > 10;
  return (
    <div className="table-wrap person-grid">
      <table>
        <caption className="visually-hidden">{t('hi.gridCaption')}</caption>
        <thead>
          <tr>
            <th scope="col" className="pg-name">{t('hi.person')}</th>
            {days.map((d) => (
              <th key={d} scope="col" className="pg-day">
                <span className="pg-wd">{f.date(d, { weekday: 'short' })}</span>
                <span className="num">{longPeriod ? Number(d.slice(8)) : f.date(d, { month: 'short', day: 'numeric' })}</span>
              </th>
            ))}
            <th scope="col" className="r">{t('hi.daysShort')}</th>
            <th scope="col" className="r">{t('hi.piecesShort')}</th>
          </tr>
        </thead>
        <tbody>
          {people.map((p) => (
            <tr key={p.key}>
              <th scope="row" className="pg-name">
                {p.driverId ? <Link to="/history" search={(prev) => ({ ...prev, driver: p.driverId! })}>{p.name}</Link> : p.name}
              </th>
              {days.map((d) => {
                const cells = p.byDay[d] ?? [];
                if (!cells.length) return <td key={d} className="pg-cell pg-empty"><span aria-label={t('hi.gridNothing')}>–</span></td>;
                return (
                  <td key={d} className="pg-cell">
                    {cells.map((c, i) => (
                      <span key={i} className={`pg-item pg-${c.status}`} title={t(DAY_LABEL[c.status as keyof typeof DAY_LABEL] ?? 'td.status.confirmed')}>
                        <strong>{c.code ?? t('hi.gridNoCode')}</strong>
                        <span className="num">{c.status === 'off' ? t('hi.gridOff') : c.pieces != null ? f.number(c.pieces) : ''}</span>
                      </span>
                    ))}
                  </td>
                );
              })}
              <td className="r num">{days.filter((d) => (p.byDay[d] ?? []).some((c) => c.status !== 'off')).length}</td>
              <td className="r num">{f.number(p.pieces)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="legend pg-legend" style={{ marginTop: 10 }}>
        <span className="legend-item"><span className="swatch pg-sw-proposed" aria-hidden="true" />{t('td.statusToConfirm')}</span>
        <span className="legend-item"><span className="swatch pg-sw-off" aria-hidden="true" />{t('td.status.off')}</span>
        <span className="legend-item muted">{t('hi.gridHint')}</span>
      </p>
    </div>
  );
}

type Pay = NonNullable<Awaited<ReturnType<typeof getHistory>>['pay']>;
const RUN_LABEL = { not_approved: 'hi.pay.notApproved', to_pay: 'hi.pay.toPay', draft: 'hi.pay.draft', ready: 'hi.pay.ready', approved: 'hi.pay.approved', reopened: 'hi.pay.reopened', paid: 'hi.pay.paid' } as const;
const RUN_TONE = { not_approved: 'waiting', to_pay: 'waiting', draft: 'waiting', ready: 'waiting', approved: 'ok', reopened: 'warn', paid: 'ok' } as const;

/**
 * What the person picked earns in the period, from every client, with payroll's own numbers (Dec 8 2026):
 * each payment that paid some of its days, the days approved and not paid yet, those not approved yet, and loan repayments.
 */
function PayPanel({ pay }: { pay: Pay }) {
  const t = useT();
  const f = useFormat();
  const short = (d: string) => f.date(d, { month: 'short', day: 'numeric' });
  if (!pay.periods.length) return <Panel title={t('hi.pay.title')}><p className="panel-body muted" style={{ margin: 0 }}>{t('hi.pay.none')}</p></Panel>;
  return (
    <Panel title={t('hi.pay.title')} id="pay">
      <Figures items={[
        { label: t('hi.pay.gross'), value: f.money(pay.grossCents), note: pay.missingRateDays ? t('hi.pay.missingRates', { count: pay.missingRateDays }) : undefined },
        { label: t('hi.pay.repaid'), value: f.money(pay.repaidCents ? -pay.repaidCents : 0) },
        { label: t('hi.pay.net'), value: f.money(pay.netCents) },
        { label: t('hi.pay.pending'), value: f.money(pay.pendingCents), note: t('hi.pay.approvedOf', { amount: f.money(pay.approvedCents) }) },
      ]} />
      <div className="table-wrap">
        <table>
          <caption className="visually-hidden">{t('hi.pay.caption')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('hi.pay.period')}</th><th scope="col">{t('hi.pay.status')}</th>
              <th scope="col" className="r">{t('hi.daysShort')}</th><th scope="col" className="r">{t('hi.piecesShort')}</th>
              <th scope="col" className="r">{t('hi.pay.work')}</th><th scope="col" className="r">{t('hi.pay.extra')}</th><th scope="col" className="r">{t('hi.pay.total')}</th>
            </tr>
          </thead>
          <tbody>
            {pay.periods.map((p) => (
              <tr key={`${p.operation}-${p.runId ?? p.status}`}>
                <td>
                  {p.runId
                    ? <Link to="/payroll/$runId" params={{ runId: p.runId }}><strong>{p.name}</strong> {short(p.start)} – {short(p.end)}</Link>
                    : <><strong>{p.name}</strong> {short(p.start)} – {short(p.end)}</>}
                  {p.partial && <span className="sub">{t('hi.pay.partial')}</span>}
                </td>
                <td><Pill tone={RUN_TONE[p.status as keyof typeof RUN_TONE] ?? 'waiting'}>{t(RUN_LABEL[p.status as keyof typeof RUN_LABEL] ?? 'hi.pay.draft')}</Pill></td>
                <td className="r num">{p.routeDays}</td>
                <td className="r num">{f.number(p.units)}</td>
                <td className="r num">{p.missingRateDays ? <span className="muted">{t('hi.pay.noRate')}</span> : f.money(p.workCents + p.bonusCents)}</td>
                <td className="r num">{p.extraJobs ? `${f.money(p.extraCents)} (${p.extraJobs})` : '–'}</td>
                <td className="r num"><strong>{f.money(p.payCents)}</strong></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="panel-body muted" style={{ margin: 0, fontSize: 13.5 }}>{t('hi.pay.hint')}</p>
    </Panel>
  );
}
