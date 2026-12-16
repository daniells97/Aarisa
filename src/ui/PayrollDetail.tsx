import { useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLocale, useT, type MessageKey } from '~/i18n';
import { addDays, todayLA, weekStart } from '~/domain/dates';
import type { getPayrollDetail } from '~/server/payroll-fns';
import { Panel } from './Panel';
import { buttonClass } from './Button';
import { Pill, type PillTone } from './Pill';
import { RoutePlate } from './RoutePlate';
import { WarningDiamond } from './WarningDiamond';
import { serviceLabel } from './service-label';
import { useFormat } from './format';
import { useClientName } from './ClientNames';
import { MissingRates, PaymentsPanel, PersonActions, PickBar, PickBox, PickProvider, PickToggle, unitKey, unitsOf, usePick } from './PayrollActions';

type Detail = Awaited<ReturnType<typeof getPayrollDetail>>;
type Person = Detail['people'][number];
type State = 'not_approved' | 'approved' | 'paid';

const STATE_TONE: Record<State, PillTone> = { not_approved: 'waiting', approved: 'warn', paid: 'ok' };
const STATE_KEY: Record<State, MessageKey> = { not_approved: 'pdt.st.not_approved', approved: 'pdt.st.approved', paid: 'pdt.st.paid' };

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
  const go = (s: { from?: string; to?: string; client?: string }) =>
    void navigate({ to: '/payroll', search: (prev: Record<string, unknown>) => ({ ...prev, ...s }) as never });
  const today = todayLA();
  // Tapping Bonuses, Extra jobs, Loans taken back or Still owed shows only those people (client request, Dec 9 2026).
  const [only, setOnly] = useState<Only | null>(null);
  const byName = q.trim() ? data.people.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase())) : data.people;
  const shown = only ? byName.filter(ONLY[only]) : byName;
  const pick = (k: Only) => setOnly((v) => (v === k ? null : k));
  const T = data.totals;
  const range = data.from === data.to ? f.date(data.from, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
    : `${f.date(data.from, { day: 'numeric', month: 'short' })} – ${f.date(data.to, { day: 'numeric', month: 'short', year: 'numeric' })}`;

  return (
    <PickProvider data={data}>
    <div className="pdt-layout">
      {/* On a phone the filters stay in sight, compact (client request, Dec 9 2026: folded, they weren't seen). */}
      <aside className="pdt-side" aria-label={t('pdt.filters')}>
        <Panel id="pdt-filters" title={t('pdt.filters')}>
          <div className="panel-body stack pdt-filters" style={{ gap: 16 }}>
            <fieldset className="pdt-group">
              <legend>{t('pdt.dates')}</legend>
              <div className="pdt-presets">
                {presets(today).map((p) => {
                  const on = p.from === data.from && p.to === data.to;
                  return <button key={p.key} type="button" className={on ? 'chip on' : 'chip'} aria-pressed={on} onClick={() => go({ from: p.from, to: p.to })}>{t(p.key)}</button>;
                })}
              </div>
              <div className="pdt-dates">
                <label className="field"><span>{t('pdt.from')}</span>
                  <input className="input" type="date" value={data.from} max={data.to} onChange={(e) => e.target.value && go({ from: e.target.value })} /></label>
                <label className="field"><span>{t('pdt.to')}</span>
                  <input className="input" type="date" value={data.to} min={data.from} onChange={(e) => e.target.value && go({ to: e.target.value })} /></label>
              </div>
            </fieldset>
            <fieldset className="pdt-group">
              <legend>{t('pdt.client')}</legend>
              <div className="pdt-clients">
                {[{ code: 'all', name: t('pdt.allClients') }, ...operations].map((o) => (
                  <label key={o.code} className={client === o.code ? 'pdt-radio on' : 'pdt-radio'}>
                    <input type="radio" name="pdt-client" checked={client === o.code} onChange={() => go({ client: o.code === 'all' ? undefined : o.code })} />
                    <span>{o.code === 'all' ? o.name : clientName(o.code)}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="field"><span>{t('pdt.search')}</span>
              <input className="input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('pdt.searchHint')} /></label>
          </div>
        </Panel>
      </aside>

      <div className="pdt-main stack" style={{ gap: 16 }}>
        <Panel id="pdt-summary" title={t('pdt.summary', { range })} aside={data.canExport &&
          <a className={buttonClass('secondary', 'sm')} download
            href={`/payroll-detail-export?${new URLSearchParams({ from: data.from, to: data.to, ...(client !== 'all' ? { client } : {}) })}`}>
            {t('px.download')}
          </a>}>
          <SummaryBlocks data={data} only={only} onOnly={(k) => setOnly(k)} />
          {T.missingRateDays > 0 && (
            <div className="notice pdt-missing" role="note" style={{ margin: '0 20px 16px' }}><WarningDiamond size={18} />
              <div className="stack" style={{ gap: 8, flex: 1, minWidth: 0 }}>
                <span>{t(T.missingRateDays === 1 ? 'pdt.missingOne' : 'pdt.missing', { count: T.missingRateDays })}</span>
                <MissingRates data={data} />
              </div></div>
          )}
        </Panel>

        <PaymentsPanel data={data} />

        <Panel id="pdt-people" title={t('pdt.people', { count: shown.length })}
          aside={<span className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {only && <button type="button" className="chip on" onClick={() => setOnly(null)} aria-label={t('pdt.showAll')}>{t(`pdt.only.${only}`)} ✕</button>}
            <PickToggle data={data} />
          </span>}>
          {shown.length === 0
            ? <p className="panel-body muted" style={{ margin: 0 }}>{t(q || only ? 'pdt.noMatch' : 'pdt.none')}</p>
            : <ul className="pdt-list">{shown.map((p) => <PersonRow key={p.key} p={p} data={data} many={data.clients.length > 1} />)}</ul>}
          {shown.length > 0 && (
            <div className="pdt-total">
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
