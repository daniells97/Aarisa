import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLocale, useT, type MessageKey } from '~/i18n';
import { addDays, todayLA, weekStart } from '~/domain/dates';
import type { getPayrollDetail } from '~/server/payroll-fns';
import { Panel } from './Panel';
import { Icon } from './icons';
import { buttonClass } from './Button';
import { Pill, type PillTone } from './Pill';
import { RoutePlate } from './RoutePlate';
import { WarningDiamond } from './WarningDiamond';
import { serviceLabel } from './service-label';
import { useFormat } from './format';
import { useClientName } from './ClientNames';
import { PayrollTable } from './PayrollTable';
import { MissingRates, PaymentsPanel, PersonActions, PickBar, PickBox, PickProvider, PickToggle, unitKey, unitsOf, usePick } from './PayrollActions';

type Detail = Awaited<ReturnType<typeof getPayrollDetail>>;
type Person = Detail['people'][number];
type State = 'not_approved' | 'approved' | 'in_payment' | 'paid';

const STATE_TONE: Record<State, PillTone> = { not_approved: 'waiting', approved: 'warn', in_payment: 'warn', paid: 'ok' };
const STATE_KEY: Record<State, MessageKey> = { not_approved: 'pdt.st.not_approved', approved: 'pdt.st.approved', in_payment: 'pdt.st.in_payment', paid: 'pdt.st.paid' };

const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
const monthEnd = (d: string) => addDays(monthStart(addDays(monthStart(d), 32)), -1);

/** Quick dates on the side: this week, last week, this month, last month. */
function presets(today: string) {
  const w = weekStart(today);
  const lastMonth = addDays(monthStart(today), -1);
  return [
    { key: 'pdt.pre.week', from: w, to: addDays(w, 6) },
    { key: 'pdt.pre.lastWeek', from: addDays(w, -7), to: addDays(w, -1) },
    { key: 'pdt.pre.twoWeeks', from: addDays(w, -7), to: addDays(w, 6) },
    { key: 'pdt.pre.month', from: monthStart(today), to: monthEnd(today) },
    { key: 'pdt.pre.lastMonth', from: monthStart(lastMonth), to: lastMonth },
  ] as const;
}

const STATUSES = ['all', 'not_approved', 'to_pay', 'paid'] as const;
type Status = (typeof STATUSES)[number];
const STATUS_OF: Record<string, Status> = { not_approved: 'not_approved', approved: 'to_pay', in_payment: 'to_pay', paid: 'paid' };

/**
 * Payroll by driver (client request, Dec 9 2026): on one side the dates and the client (or all clients); on the
 * other each person with their routes, days, extra jobs, bonuses, loans and where the money stands.
 */
export function PayrollDetail({ data, operations, client }: { data: Detail; operations: { code: string; name: string }[]; client: string }) {
  const t = useT();
  const f = useFormat();
  const navigate = useNavigate();
  const clientName = useClientName();
  const [q, setQ] = useState('');
  const [showDetail, setShowDetail] = useState(false);
  // Table on a wide screen, list on a phone; the choice is remembered (Dec 16 2026).
  const [view, setViewState] = useState<'list' | 'table'>('list');
  useEffect(() => {
    const saved = window.localStorage.getItem('aarisa.payrollView');
    setViewState(saved === 'list' || saved === 'table' ? saved : window.matchMedia('(min-width: 900px)').matches ? 'table' : 'list');
  }, []);
  const setView = (v: 'list' | 'table') => { setViewState(v); window.localStorage.setItem('aarisa.payrollView', v); };
  const go = (s: { from?: string; to?: string; client?: string }) =>
    void navigate({ to: '/payroll', search: (prev: Record<string, unknown>) => ({ ...prev, ...s }) as never });
  const today = todayLA();
  // Tapping Bonuses, Extra jobs, Loans taken back or Still owed shows only those people (client request, Dec 9 2026).
  const [only, setOnly] = useState<Only | null>(null);
  const byName = q.trim() ? data.people.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase())) : data.people;
  // Status filter (Dec 16 2026): people with at least one day or extra job in that step.
  const [status, setStatus] = useState<Status>('all');
  const inStatus = (p: Person) => status === 'all' || [...p.days, ...p.extras].some((x) => STATUS_OF[x.state] === status);
  const shown = (only ? byName.filter(ONLY[only]) : byName).filter(inStatus);
  // When the filters scroll away, a small bar stays on top with what's filtered (client request, Dec 16 2026).
  const barRef = useRef<HTMLElement>(null);
  const [barGone, setBarGone] = useState(false);
  useEffect(() => {
    const el = barRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([e]) => setBarGone(!e!.isIntersecting && e!.boundingClientRect.top < 0));
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const pick = (k: Only) => setOnly((v) => (v === k ? null : k));
  const T = data.totals;
  const range = data.from === data.to ? f.date(data.from, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
    : `${f.date(data.from, { day: 'numeric', month: 'short' })} – ${f.date(data.to, { day: 'numeric', month: 'short', year: 'numeric' })}`;

  return (
    <PickProvider data={data}>
    <div className="pdt-layout">
      <div className="fb-mini-wrap" aria-hidden={!barGone}>
        {barGone && (
          <div className="fb-mini">
            <span className="fb-mini-what"><Icon name="calendar" width={16} height={16} aria-hidden="true" /> <strong>{range}</strong>
              <span> · {client === 'all' ? t('pdt.allClients') : clientName(client)}</span>
              {status !== 'all' && <span> · {t(`fb.st.${status}`)}</span>}
              {q.trim() && <span> · “{q.trim()}”</span>}</span>
            <button type="button" className={buttonClass('secondary', 'sm')} onClick={() => { barRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); barRef.current?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true }); }}>{t('fb.change')}</button>
          </div>
        )}
      </div>
      {/* Filter bar (Dec 16 2026, second pass): two compact rows, inline labels, soft blue for what's picked.
          Row 1: period (dates and quick dates). Row 2: client, status and driver search. Same behavior. */}
      <section className="fx" ref={barRef} aria-label={t('pdt.filters')}>
        <div className="fx-row">
          <span className="fx-label" id="fx-period">{t('fb.period')}</span>
          <div className="fx-dates">
            <label className="fx-date"><span className="visually-hidden">{t('pdt.from')}</span>
              <input className="fx-input" type="date" aria-label={t('pdt.from')} value={data.from} max={data.to} onChange={(e) => e.target.value && go({ from: e.target.value })} /></label>
            <span className="fx-dash" aria-hidden="true">→</span>
            <label className="fx-date"><span className="visually-hidden">{t('pdt.to')}</span>
              <input className="fx-input" type="date" aria-label={t('pdt.to')} value={data.to} min={data.from} onChange={(e) => e.target.value && go({ to: e.target.value })} /></label>
          </div>
          <div className="fx-chips" role="group" aria-labelledby="fx-period">
            {presets(today).map((p) => {
              const on = p.from === data.from && p.to === data.to;
              return <button key={p.key} type="button" className={on ? 'fx-chip on' : 'fx-chip'} aria-pressed={on} onClick={() => go({ from: p.from, to: p.to })}>{t(p.key)}</button>;
            })}
          </div>
        </div>
        <div className="fx-row">
          <div className="fx-group" role="radiogroup" aria-labelledby="fx-client">
            <span className="fx-label" id="fx-client">{t('pdt.client')}</span>
            <div className="fx-chips">
              {[{ code: 'all', name: t('pdt.allClients') }, ...operations].map((o) => (
                <button key={o.code} type="button" role="radio" aria-checked={client === o.code} className={client === o.code ? 'fx-chip on' : 'fx-chip'}
                  onClick={() => go({ client: o.code === 'all' ? undefined : o.code })}>{o.code === 'all' ? o.name : clientName(o.code)}</button>
              ))}
            </div>
          </div>
          <div className="fx-group" role="radiogroup" aria-labelledby="fx-status">
            <span className="fx-label" id="fx-status">{t('fb.status')}</span>
            <div className="fx-chips">
              {STATUSES.map((k) => (
                <button key={k} type="button" role="radio" aria-checked={status === k} className={status === k ? 'fx-chip on' : 'fx-chip'} onClick={() => setStatus(k)}>{t(`fb.st.${k}`)}</button>
              ))}
            </div>
          </div>
          <div className="fx-search">
            <Icon name="search" width={16} height={16} aria-hidden="true" />
            {/* The drivers of these dates show as you type (native list, no new dependency). */}
            <input className="fx-input" type="search" list="fx-drivers" aria-label={t('fb.driver')} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('fb.searchHint')} />
            <datalist id="fx-drivers">{data.people.map((p) => <option key={p.key} value={p.name} />)}</datalist>
          </div>
        </div>
      </section>

      <div className="pdt-main stack" style={{ gap: 16 }}>
        <Panel id="pdt-summary" title={t('pdt.summary', { range })} aside={<span className="row" style={{ gap: 8 }}>
          <button type="button" className={buttonClass('secondary', 'sm')} aria-expanded={showDetail} onClick={() => setShowDetail((v) => !v)}>{t(showDetail ? 'kpi.hide' : 'kpi.detail')}</button>
          {data.canExport && <a className={buttonClass('secondary', 'sm')} download
            href={`/payroll-detail-export?${new URLSearchParams({ from: data.from, to: data.to, ...(client !== 'all' ? { client } : {}) })}`}>
            {t('px.download')}
          </a>}</span>}>
          <KpiRow data={data} />
          {showDetail && <SummaryBlocks data={data} only={only} onOnly={(k) => setOnly(k)} />}
          {T.missingRateDays > 0 && (
            <div className="notice pdt-missing" role="note" style={{ margin: '0 20px 16px' }}><WarningDiamond size={18} />
              <div className="stack" style={{ gap: 8, flex: 1, minWidth: 0 }}>
                <span>{t(T.missingRateDays === 1 ? 'pdt.missingOne' : 'pdt.missing', { count: T.missingRateDays })}</span>
                <MissingRates data={data} />
              </div></div>
          )}
        </Panel>

        <UnpaidNotice data={data} />
        <PaymentsPanel data={data} />

        <Panel id="pdt-people" title={t('pdt.people', { count: shown.length })}
          aside={<span className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {only && <button type="button" className="chip on" onClick={() => setOnly(null)} aria-label={t('pdt.showAll')}>{t(`pdt.only.${only}`)} ✕</button>}
            <span className="seg desktop-only-inline" role="group" aria-label={t('view.label')}>
              <button type="button" aria-pressed={view === 'list'} className={view === 'list' ? 'on' : ''} onClick={() => setView('list')}>{t('view.list')}</button>
              <button type="button" aria-pressed={view === 'table'} className={view === 'table' ? 'on' : ''} onClick={() => setView('table')}>{t('view.table')}</button>
            </span>
            <PickToggle data={data} />
          </span>}>
          {shown.length === 0
            ? <p className="panel-body muted" style={{ margin: 0 }}>{t(q || only ? 'pdt.noMatch' : 'pdt.none')}</p>
            : view === 'table'
              ? <>
                <div className="desktop-only"><PayrollTable people={shown} data={data} many={data.clients.length > 1} /></div>
                <ul className="pdt-list phone-only">{shown.map((p) => <PersonRow key={p.key} p={p} data={data} many={data.clients.length > 1} />)}</ul>
              </>
              : <ul className="pdt-list">{shown.map((p) => <PersonRow key={p.key} p={p} data={data} many={data.clients.length > 1} />)}</ul>}
          {shown.length > 0 && (
            <div className={view === 'list' ? 'pdt-total' : 'pdt-total phone-only-flex'}>
              <span>{t('pdt.totalOf', { count: shown.length })}</span>
              <strong className="num">{f.money(shown.reduce((s, p) => s + p.netCents, 0))}</strong>
            </div>
          )}
        </Panel>
        <PickBar data={data} />
      </div>
    </div>
    </PickProvider>
  );
}


/** The main figures in one compact row (client request, Dec 16 2026); "See detail" opens the breakdown. */
function KpiRow({ data }: { data: Detail }) {
  const t = useT();
  const f = useFormat();
  const T = data.totals;
  const m = data.money;
  const tiles: { key: string; label: string; value: string; sub?: string; tone?: 'neg' }[] = [
    { key: 'earned', label: t('kpi.earned'), value: f.money(T.grossCents), sub: t('kpi.earnedSub', { people: f.number(T.people), days: f.number(T.routeDays) }) },
    { key: 'paid', label: t('kpi.paid'), value: f.money(T.paidCents) },
    { key: 'toPay', label: t('kpi.toPay'), value: f.money(T.approvedCents + T.notApprovedCents), sub: t('kpi.toPaySub', { approved: f.money(T.approvedCents), not: f.money(T.notApprovedCents) }) },
    { key: 'loans', label: t('kpi.loans'), value: f.money(T.repaidCents ? -T.repaidCents : 0), sub: T.owedCents ? t('kpi.owed', { amount: f.money(T.owedCents) }) : undefined },
    { key: 'net', label: t('kpi.net'), value: f.money(T.netCents), tone: T.netCents < 0 ? 'neg' : undefined },
  ];
  if (m) tiles.push(m.hasKnown
    ? { key: 'profit', label: t('kpi.profit'), value: f.money(m.profitCents), tone: m.profitCents < 0 ? 'neg' : undefined, sub: m.revenueCents > 0 ? t('pdt.m.margin', { pct: Math.round((m.profitCents / m.revenueCents) * 100) }) : undefined }
    : { key: 'profit', label: t('kpi.profit'), value: t('sb.noData') });
  return (
    <dl className="kpi-row">
      {tiles.map((x) => (
        <div key={x.key} className="kpi">
          <dt>{x.label}</dt>
          <dd className={x.tone === 'neg' ? 'num neg' : 'num'}>{x.value}</dd>
          {x.sub && <dd className="kpi-sub">{x.sub}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** Payments approved and not marked paid yet, so the money isn't forgotten (Dec 16 2026). */
function UnpaidNotice({ data }: { data: Detail }) {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  // Only payments outside these dates: the ones inside are listed in "Payments of these dates" (Dec 16 2026).
  const open = data.unpaidElsewhere;
  if (!open.length) return null;
  const short = (d: string) => f.date(d, { day: 'numeric', month: 'short' });
  return (
    <div className="notice unpaid-notice" role="note"><WarningDiamond size={18} />
      <div className="stack" style={{ gap: 6, flex: 1, minWidth: 0 }}>
        <strong>{t(open.length === 1 ? 'up.titleOne' : 'up.title', { count: open.length })}</strong>
        {open.map((d) => (
          <span key={d.runId} className="unpaid-line">
            <span>{clientName(d.operation)} · {short(d.start)} – {short(d.end)} · <span className="num">{f.money(d.payCents)}</span>
</span>
            <Link className={buttonClass('secondary', 'sm')} to="/payroll/$runId" params={{ runId: d.runId }}>{t('up.go')}</Link>
          </span>
        ))}
      </div>
    </div>
  );
}

type Detail_ = 'bonus' | 'extra' | 'loans';

/**
 * The payroll summary as a short story (client request, Dec 14 2026): what the drivers earned, how its payment
 * stands, and (money roles) what it leaves Aarisa. One big figure per block and its breakdown under it; bonuses,
 * extra jobs and loans open a short list, one line each, with its total.
 */
function SummaryBlocks({ data, only, onOnly }: { data: Detail; only: Only | null; onOnly: (k: Only | null) => void }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const [open, setOpen] = useState<Detail_ | null>(null);
  const T = data.totals;
  const m = data.money;
  const toPay = T.approvedCents + T.notApprovedCents;
  const day = (d: string) => f.date(d, { weekday: 'short', day: 'numeric', month: 'short' });
  const toggle = (k: Detail_) => setOpen((v) => (v === k ? null : k));
  const Row = ({ label, cents, sign, k }: { label: string; cents: number; sign?: '−'; k?: Detail_ }) => {
    const value = <span className="num">{sign && cents ? `${sign} ` : ''}{f.money(cents)}</span>;
    return k && cents ? (
      <button type="button" className={open === k ? 'sb-row sb-link on' : 'sb-row sb-link'} aria-expanded={open === k} onClick={() => toggle(k)}>
        <span>{label} <span aria-hidden="true">{open === k ? '▴' : '▾'}</span></span>{value}
      </button>
    ) : <div className="sb-row"><span>{label}</span>{value}</div>;
  };

  type Line = { key: string; who: string; what: string; cents: number; note?: string };
  const lines: Line[] = open === 'bonus'
    ? data.people.flatMap((p) => p.days.filter((d) => d.bonusCents).map((d, i) => ({ key: `${p.key}${d.date}${i}`, who: p.name, what: [day(d.date), d.route].filter(Boolean).join(' · '), cents: d.bonusCents })))
    : open === 'extra'
      ? data.people.flatMap((p) => p.extras.map((x, i) => ({ key: `${p.key}${x.date}${i}`, who: p.name, what: [day(x.date), serviceLabel({ name: x.service, nameEs: x.serviceEs }, locale), x.order].filter(Boolean).join(' · '), cents: x.payCents })))
      : open === 'loans'
        ? data.people.flatMap((p) => (p.loans?.items ?? []).filter((l) => l.repaidInRangeCents).map((l) => ({
          key: l.id, who: p.name, what: `${t(l.kind === 'advance' ? 'pdt.kind.advance' : 'pdt.kind.loan')} · ${day(l.givenOn)}`, cents: l.repaidInRangeCents,
          note: l.balanceCents > 0 ? t('sb.stillOwes', { amount: f.money(l.balanceCents) }) : undefined,
        })))
        : [];
  const filterFor: Record<Detail_, Only> = { bonus: 'bonus', extra: 'extra', loans: 'repaid' };

  return (
    <div className="sb">
      <div className={m ? 'sb-blocks three' : 'sb-blocks'}>
        <section className="sb-block" aria-labelledby="sb-earned">
          <h3 id="sb-earned" className="sb-title">{t('sb.earned')}</h3>
          <p className="sb-big num">{f.money(T.grossCents)}</p>
          <Row label={t('sb.routes')} cents={T.workCents} />
          <Row label={t('pdt.f.bonus')} cents={T.bonusCents} k="bonus" />
          <Row label={t('pdt.f.extras')} cents={T.extraCents} k="extra" />
          <p className="sb-note muted">{t('sb.work', { people: f.number(T.people), days: f.number(T.routeDays), units: f.number(T.units) })}</p>
        </section>
        <section className="sb-block" aria-labelledby="sb-pay">
          <h3 id="sb-pay" className="sb-title">{t('sb.payment')}</h3>
          <p className="sb-big num">{f.money(toPay)}</p>
          <p className="sb-sub muted">{t('sb.toPay')}</p>
          <Row label={t('pdt.f.paid')} cents={T.paidCents} />
          <Row label={t('pdt.f.approved')} cents={T.approvedCents} />
          <Row label={t('pdt.f.notApproved')} cents={T.notApprovedCents} />
          <Row label={t('sb.loans')} cents={T.repaidCents} sign="−" k="loans" />
          <div className="sb-row strong"><span>{t('sb.net')}</span><span className="num">{f.money(T.netCents)}</span></div>
          {T.owedCents > 0 && <p className="sb-note muted">{t('pdt.f.owed', { amount: f.money(T.owedCents) })}</p>}
        </section>
        {m && (
          <section className="sb-block" aria-labelledby="sb-profit">
            <h3 id="sb-profit" className="sb-title">{t('sb.profit')}</h3>
            {m.hasKnown ? <>
              <p className={m.profitCents < 0 ? 'sb-big num neg' : 'sb-big num'}>{f.money(m.profitCents)}</p>
              {m.revenueCents > 0 && <p className="sb-sub muted">{t('pdt.m.margin', { pct: Math.round((m.profitCents / m.revenueCents) * 100) })}</p>}
              <Row label={t('pdt.m.revenue')} cents={m.revenueCents} />
              <Row label={t('sb.driversEarned')} cents={m.payCents} sign="−" />
            </> : <p className="sb-big muted">{t('sb.noData')}</p>}
            {m.unknown.length > 0 && <p className="sb-note muted">{t('pdt.m.unknown', { clients: m.unknown.join(', ') })}</p>}
          </section>
        )}
      </div>
      {open && (
        <div className="sb-detail">
          <ul>
            {lines.map((l) => (
              <li key={l.key}><span><strong>{l.who}</strong> · {l.what}{l.note ? <span className="muted"> · {l.note}</span> : null}</span><span className="num">{f.money(l.cents)}</span></li>
            ))}
          </ul>
          <div className="sb-detail-foot">
            <button type="button" className="linklike" aria-pressed={only === filterFor[open]} onClick={() => onOnly(only === filterFor[open] ? null : filterFor[open])}>
              {t(only === filterFor[open] ? 'pdt.showAll' : 'sb.onlyThese')}
            </button>
            <strong className="num">{t('sb.total', { amount: f.money(lines.reduce((s, l) => s + l.cents, 0)) })}</strong>
          </div>
        </div>
      )}
    </div>
  );
}

type Only = 'bonus' | 'extra' | 'repaid' | 'owes';
const ONLY: Record<Only, (p: Person) => boolean> = {
  bonus: (p) => p.bonusCents > 0,
  extra: (p) => p.extras.length > 0,
  repaid: (p) => p.repaidCents > 0,
  owes: (p) => (p.loans?.owedCents ?? 0) > 0,
};

/**
 * At most three small marks under a person's name, only when there is something (client request, Dec 9 2026):
 * bonuses, extra jobs, and a loan — what they owe and what was taken back here, amber while nothing was.
 */
function Marks({ p }: { p: Person }) {
  const t = useT();
  const f = useFormat();
  const owed = p.loans?.owedCents ?? 0;
  if (!p.bonusCents && !p.extras.length && !owed && !p.repaidCents) return null;
  return (
    <span className="pdt-marks">
      {p.bonusCents > 0 && <span className="mark">{t('pdt.mark.bonus', { amount: f.money(p.bonusCents) })}</span>}
      {p.extras.length > 0 && <span className="mark">{t(p.extras.length === 1 ? 'pdt.mark.extraOne' : 'pdt.mark.extra', { n: f.number(p.extras.length), amount: f.money(p.extraCents) })}</span>}
      {(owed > 0 || p.repaidCents > 0) && (
        <span className={p.repaidCents ? 'mark mark-loan' : 'mark mark-owes'}>
          {owed > 0 && t('pdt.mark.owes', { amount: f.money(owed) })}
          {owed > 0 && p.repaidCents > 0 && ' · '}
          {p.repaidCents > 0 && t('pdt.mark.repaid', { amount: f.money(p.repaidCents) })}
          {owed > 0 && !p.repaidCents && <span className="visually-hidden"> {t('pdt.mark.notRepaid')}</span>}
        </span>
      )}
    </span>
  );
}

function PersonRow({ p, data, many }: { p: Person; data: Detail; many: boolean }) {
  const { from, to } = data;
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const clientName = useClientName();
  const [open, setOpen] = useState(false);
  const st: State = p.state;
  const day = (d: string) => f.date(d, { weekday: 'short', day: 'numeric', month: 'short' });
  const id = `pdt-${p.key.replace(/[^a-z0-9]/gi, '')}`;
  const pick = usePick();
  const units = unitsOf(p);
  const unitOf = (client: string, date: string) => (p.payeeId ? units.filter((u) => u.key === unitKey(client, date, p.payeeId!)) : []);
  return (
    <li className={['pdt-person', open ? 'open' : '', pick.on ? 'picking' : ''].filter(Boolean).join(' ')}>
      <PickBox data={data} units={units} label={t('pick.person', { name: p.name })} />
      <button type="button" className="pdt-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
        <span className="pdt-name">
          <strong>{p.name}</strong>
          <span className="sub">
            {p.contractor && `${t('pdt.contractor')} · `}
            {many && `${p.clients.map(clientName).join(', ')} · `}
            {t('pdt.line', { days: f.number(p.routeDays), units: f.number(p.units) })}
          </span>
          <Marks p={p} />
          <span className={`pdt-state-m pdt-dot st-${st}`}>{t(STATE_KEY[st])}</span>
        </span>
        <span className="pdt-codes" aria-hidden="true">{p.routes.filter((r) => r.code).slice(0, 4).map((r) => <RoutePlate key={`${r.client}${r.code}`} code={r.code} size="sm" />)}</span>
        <Pill tone={STATE_TONE[st]}>{t(STATE_KEY[st])}</Pill>
        <span className="pdt-money num">{f.money(p.netCents)}</span>
        <span className="pdt-chev" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="pdt-body" id={id}>
          <PersonActions p={p} data={data} />
          <dl className="pdt-sums">
            <div><dt>{t('pdt.f.work')}</dt><dd className="num">{f.money(p.workCents)}</dd></div>
            <div><dt>{t('pdt.f.bonus')}</dt><dd className="num">{f.money(p.bonusCents)}</dd></div>
            <div><dt>{t('pdt.f.extras')}</dt><dd className="num">{f.money(p.extraCents)}</dd></div>
            <div><dt>{t('pdt.f.repaid')}</dt><dd className="num">{f.money(p.repaidCents ? -p.repaidCents : 0)}</dd></div>
            <div className="strong"><dt>{t('pdt.net')}</dt><dd className="num">{f.money(p.netCents)}</dd></div>
            {p.profitCents != null && <div><dt>{t('pdt.m.personProfit')}</dt><dd className={p.profitCents < 0 ? 'num neg' : 'num'}>{f.money(p.profitCents)}</dd></div>}
          </dl>
          <p className="pdt-states muted">
            {t('pdt.statesLine', { paid: f.money(p.paidCents), approved: f.money(p.approvedCents), notApproved: f.money(p.notApprovedCents) })}
          </p>
          {p.missingRateDays > 0 && <p className="notice" role="note" style={{ margin: 0 }}><WarningDiamond size={16} /><span>{t(p.missingRateDays === 1 ? 'pdt.missingOne' : 'pdt.missing', { count: p.missingRateDays })}</span></p>}

          {p.routes.length > 0 && (
            <section>
              <h3 className="pdt-h">{t('pdt.routes')}</h3>
              <div className="table-wrap desktop-only"><table className="pdt-table">
                <thead><tr><th scope="col">{t('pdt.c.route')}</th>{many && <th scope="col">{t('pdt.c.client')}</th>}<th scope="col" className="r">{t('pdt.c.days')}</th><th scope="col" className="r">{t('pdt.c.units')}</th><th scope="col" className="r">{t('pdt.c.pay')}</th></tr></thead>
                <tbody>{p.routes.map((r) => (
                  <tr key={`${r.client}|${r.code}`}><td>{r.code ? <RoutePlate code={r.code} /> : <span className="muted">–</span>}</td>{many && <td>{clientName(r.client)}</td>}
                    <td className="r num">{f.number(r.days)}</td><td className="r num">{f.number(r.units)}</td><td className="r num">{f.money(r.payCents)}</td></tr>
                ))}</tbody>
              </table></div>
              <ul className="pdt-cards phone-only">{p.routes.map((r) => (
                <li key={`${r.client}|${r.code}`}>
                  <span className="pdt-card-main">{r.code ? <RoutePlate code={r.code} size="sm" /> : null}<span>{clientName(r.client)}<span className="sub">{t('pdt.line', { days: f.number(r.days), units: f.number(r.units) })}</span></span></span>
                  <strong className="num">{f.money(r.payCents)}</strong>
                </li>
              ))}</ul>
            </section>
          )}

          {p.days.length > 0 && (
            <section>
              <h3 className="pdt-h">{t('pdt.days')}</h3>
              <div className="table-wrap desktop-only"><table className="pdt-table">
                <thead><tr>{pick.on && <th scope="col" className="pick-col"><span className="visually-hidden">{t('pdt.c.pick')}</span></th>}<th scope="col">{t('pdt.c.date')}</th>{many && <th scope="col">{t('pdt.c.client')}</th>}<th scope="col">{t('pdt.c.route')}</th><th scope="col" className="r">{t('pdt.c.units')}</th><th scope="col" className="r">{t('pdt.c.pay')}</th><th scope="col" className="r">{t('pdt.c.bonus')}</th><th scope="col">{t('pdt.c.state')}</th></tr></thead>
                <tbody>{p.days.map((d, i) => (
                  <tr key={i}>{pick.on && <td className="pick-col"><PickBox data={data} units={unitOf(d.client, d.date)} label={t('pick.day', { day: day(d.date) })} /></td>}<td>{day(d.date)}</td>{many && <td>{clientName(d.client)}</td>}<td>{d.route ?? '–'}</td>
                    <td className="r num">{f.number(d.units)}</td>
                    <td className="r num">{d.missingRate ? <span className="row" style={{ gap: 4, justifyContent: 'flex-end' }}><WarningDiamond size={14} />{f.money(d.workCents)}</span> : f.money(d.workCents)}</td>
                    <td className="r num">{d.bonusCents ? f.money(d.bonusCents) : '–'}</td>
                    <td><Pill tone={STATE_TONE[d.state]}>{t(STATE_KEY[d.state])}</Pill></td></tr>
                ))}</tbody>
              </table></div>
              <ul className="pdt-cards phone-only">{p.days.map((d, i) => (
                <li key={i}>
                  <span className="pdt-card-main"><PickBox data={data} units={unitOf(d.client, d.date)} label={t('pick.day', { day: day(d.date) })} /><span><strong>{day(d.date)}</strong>
                    <span className="sub">{[many ? clientName(d.client) : null, d.route, t('pdt.unitsN', { n: f.number(d.units) })].filter(Boolean).join(' · ')}</span></span></span>
                  <span className="pdt-card-end">
                    <strong className="num">{d.missingRate && <WarningDiamond size={14} />}{f.money(d.workCents + d.bonusCents)}</strong>
                    {d.bonusCents > 0 && <span className="sub">{t('pdt.mark.bonus', { amount: f.money(d.bonusCents) })}</span>}
                    <span className={`pdt-dot st-${d.state}`}>{t(STATE_KEY[d.state])}</span>
                  </span>
                </li>
              ))}</ul>
            </section>
          )}

          <section>
            <h3 className="pdt-h">{t('pdt.extras')}</h3>
            {p.extras.length === 0 ? <p className="muted" style={{ margin: 0 }}>{t('pdt.noExtras')}</p> : (<>
              <div className="table-wrap desktop-only"><table className="pdt-table">
                <thead><tr>{pick.on && <th scope="col" className="pick-col"><span className="visually-hidden">{t('pdt.c.pick')}</span></th>}<th scope="col">{t('pdt.c.date')}</th>{many && <th scope="col">{t('pdt.c.client')}</th>}<th scope="col">{t('pdt.c.job')}</th><th scope="col" className="r">{t('pdt.c.pay')}</th><th scope="col">{t('pdt.c.state')}</th></tr></thead>
                <tbody>{p.extras.map((x, i) => (
                  <tr key={i}>{pick.on && <td className="pick-col"><PickBox data={data} units={unitOf(x.client, x.date)} label={t('pick.day', { day: day(x.date) })} /></td>}<td>{day(x.date)}</td>{many && <td>{clientName(x.client)}</td>}
                    <td>{serviceLabel({ name: x.service, nameEs: x.serviceEs }, locale)}{x.order && <span className="muted"> · #{x.order}</span>}{x.note && <span className="sub">{x.note}</span>}</td>
                    <td className="r num">{f.money(x.payCents)}</td>
                    <td><Pill tone={STATE_TONE[x.state]}>{t(STATE_KEY[x.state])}</Pill></td></tr>
                ))}</tbody>
              </table></div>
              <ul className="pdt-cards phone-only">{p.extras.map((x, i) => (
                <li key={i}>
                  <span className="pdt-card-main"><PickBox data={data} units={unitOf(x.client, x.date)} label={t('pick.day', { day: day(x.date) })} /><span><strong>{serviceLabel({ name: x.service, nameEs: x.serviceEs }, locale)}</strong>
                    <span className="sub">{[day(x.date), many ? clientName(x.client) : null, x.order ? `#${x.order}` : null, x.note].filter(Boolean).join(' · ')}</span></span></span>
                  <span className="pdt-card-end"><strong className="num">{f.money(x.payCents)}</strong><span className={`pdt-dot st-${x.state}`}>{t(STATE_KEY[x.state])}</span></span>
                </li>
              ))}</ul>
            </>)}
          </section>

          {!p.contractor && (
            <section>
              <h3 className="pdt-h">{t('pdt.loans')}</h3>
              {!p.loans ? <p className="muted" style={{ margin: 0 }}>{t('pdt.noLoans')}</p> : (
                <>
                  <p style={{ margin: '0 0 8px' }}>{t('pdt.loansLine', { owed: f.money(p.loans.owedCents), given: f.money(p.loans.givenCents), repaid: f.money(p.loans.repaidCents) })}</p>
                  <div className="table-wrap desktop-only"><table className="pdt-table">
                    <thead><tr><th scope="col">{t('pdt.c.given')}</th><th scope="col">{t('pdt.c.kind')}</th><th scope="col" className="r">{t('pdt.c.amount')}</th><th scope="col" className="r">{t('pdt.c.repaidHere')}</th><th scope="col" className="r">{t('pdt.c.left')}</th></tr></thead>
                    <tbody>{p.loans.items.map((l, i) => (
                      <tr key={i}><td>{f.date(l.givenOn, { day: 'numeric', month: 'short', year: 'numeric' })}</td>
                        <td>{t(`pdt.kind.${l.kind}` as MessageKey)}{l.note && <span className="sub">{l.note}</span>}</td>
                        <td className="r num">{f.money(l.amountCents)}</td><td className="r num">{l.repaidInRangeCents ? f.money(l.repaidInRangeCents) : '–'}</td><td className="r num">{f.money(Math.max(0, l.balanceCents))}</td></tr>
                    ))}</tbody>
                  </table></div>
                  <ul className="pdt-cards phone-only">{p.loans.items.map((l, i) => (
                    <li key={i}>
                      <span className="pdt-card-main"><span><strong>{t(`pdt.kind.${l.kind}` as MessageKey)} · {f.money(l.amountCents)}</strong>
                        <span className="sub">{[f.date(l.givenOn, { day: 'numeric', month: 'short' }), l.repaidInRangeCents ? t('pdt.mark.repaid', { amount: f.money(l.repaidInRangeCents) }) : null, l.note].filter(Boolean).join(' · ')}</span></span></span>
                      <span className="pdt-card-end"><span className="sub">{t('pdt.c.left')}</span><strong className="num">{f.money(Math.max(0, l.balanceCents))}</strong></span>
                    </li>
                  ))}</ul>
                </>
              )}
            </section>
          )}

          {p.driverId && (
            <p style={{ margin: 0 }}>
              <Link to="/history" search={{ period: 'range', from, to, driver: p.driverId, view: 'pay' } as never}>{t('pdt.inHistory')}</Link>
            </p>
          )}
        </div>
      )}
    </li>
  );
}
