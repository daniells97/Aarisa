import { useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLocale, useT, type MessageKey } from '~/i18n';
import { addDays, todayLA, weekStart } from '~/domain/dates';
import type { getPayrollDetail } from '~/server/payroll-fns';
import { Figures, Panel } from './Panel';
import { buttonClass } from './Button';
import { Pill, type PillTone } from './Pill';
import { RoutePlate } from './RoutePlate';
import { WarningDiamond } from './WarningDiamond';
import { serviceLabel } from './service-label';
import { useFormat } from './format';
import { useClientName } from './ClientNames';
import { MissingRates, PaymentsPanel, PersonActions } from './PayrollActions';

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
  // On a phone the filters fold into one bar that says what is chosen (Dec 9 2026).
  const [filtersOpen, setFiltersOpen] = useState(false);
  const go = (s: { from?: string; to?: string; client?: string }) =>
    void navigate({ to: '/payroll', search: (prev: Record<string, unknown>) => ({ ...prev, ...s }) as never });
  const today = todayLA();
  const shown = q.trim() ? data.people.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase())) : data.people;
  const T = data.totals;
  const range = data.from === data.to ? f.date(data.from, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
    : `${f.date(data.from, { day: 'numeric', month: 'short' })} – ${f.date(data.to, { day: 'numeric', month: 'short', year: 'numeric' })}`;

  return (
    <div className="pdt-layout">
      <aside className={filtersOpen ? 'pdt-side open' : 'pdt-side'} aria-label={t('pdt.filters')}>
        <Panel title={t('pdt.filters')}>
          <button type="button" className="pdt-toggle" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((v) => !v)}>
            <span><strong>{range}</strong><span className="sub">{client === 'all' ? t('pdt.allClients') : clientName(client)}</span></span>
            <span className="pdt-toggle-do">{t(filtersOpen ? 'pdt.hideFilters' : 'pdt.change')}</span>
          </button>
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
        <Panel title={t('pdt.summary', { range })} aside={
          <a className={buttonClass('secondary', 'sm')} download
            href={`/payroll-detail-export?${new URLSearchParams({ from: data.from, to: data.to, ...(client !== 'all' ? { client } : {}) })}`}>
            {t('px.download')}
          </a>}>
          <Figures items={[
            { label: t('pdt.f.gross'), value: f.money(T.grossCents), note: t('pdt.f.grossNote', { people: f.number(T.people), days: f.number(T.routeDays), extras: f.number(T.extraJobs) }) },
            { label: t('pdt.f.paid'), value: f.money(T.paidCents) },
            { label: t('pdt.f.approved'), value: f.money(T.approvedCents), note: t('pdt.f.approvedNote') },
            { label: t('pdt.f.notApproved'), value: f.money(T.notApprovedCents), note: t('pdt.f.notApprovedNote') },
          ]} />
          <Figures items={[
            { label: t('pdt.f.work'), value: f.money(T.workCents), note: t('pdt.f.units', { n: f.number(T.units) }) },
            { label: t('pdt.f.bonus'), value: f.money(T.bonusCents) },
            { label: t('pdt.f.extras'), value: f.money(T.extraCents) },
            { label: t('pdt.f.repaid'), value: f.money(T.repaidCents ? -T.repaidCents : 0), note: T.owedCents ? t('pdt.f.owed', { amount: f.money(T.owedCents) }) : undefined },
          ]} />
          {T.missingRateDays > 0 && (
            <div className="notice pdt-missing" role="note" style={{ margin: '0 20px 16px' }}><WarningDiamond size={18} />
              <div className="stack" style={{ gap: 8, flex: 1, minWidth: 0 }}>
                <span>{t(T.missingRateDays === 1 ? 'pdt.missingOne' : 'pdt.missing', { count: T.missingRateDays })}</span>
                <MissingRates data={data} />
              </div></div>
          )}
        </Panel>

        <PaymentsPanel data={data} />

        <Panel title={t('pdt.people', { count: shown.length })}>
          {shown.length === 0
            ? <p className="panel-body muted" style={{ margin: 0 }}>{t(q ? 'pdt.noMatch' : 'pdt.none')}</p>
            : <ul className="pdt-list">{shown.map((p) => <PersonRow key={p.key} p={p} data={data} many={data.clients.length > 1} />)}</ul>}
          {shown.length > 0 && (
            <div className="pdt-total">
              <span>{t('pdt.totalOf', { count: shown.length })}</span>
              <strong className="num">{f.money(shown.reduce((s, p) => s + p.netCents, 0))}</strong>
            </div>
          )}
        </Panel>
      </div>
    </div>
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
  return (
    <li className={open ? 'pdt-person open' : 'pdt-person'}>
      <button type="button" className="pdt-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
        <span className="pdt-name">
          <strong>{p.name}</strong>
          <span className="sub">
            {p.contractor && `${t('pdt.contractor')} · `}
            {many && `${p.clients.map(clientName).join(', ')} · `}
            {t('pdt.line', { days: f.number(p.routeDays), units: f.number(p.units) })}{p.extras.length > 0 && ` · ${t(p.extras.length === 1 ? 'pdt.extraOne' : 'pdt.extraMany', { n: f.number(p.extras.length) })}`}
          </span>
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
          </dl>
          <p className="pdt-states muted">
            {t('pdt.statesLine', { paid: f.money(p.paidCents), approved: f.money(p.approvedCents), notApproved: f.money(p.notApprovedCents) })}
          </p>
          {p.missingRateDays > 0 && <p className="notice" role="note" style={{ margin: 0 }}><WarningDiamond size={16} /><span>{t(p.missingRateDays === 1 ? 'pdt.missingOne' : 'pdt.missing', { count: p.missingRateDays })}</span></p>}

          {p.routes.length > 0 && (
            <section>
              <h3 className="pdt-h">{t('pdt.routes')}</h3>
              <div className="table-wrap"><table className="pdt-table">
                <thead><tr><th scope="col">{t('pdt.c.route')}</th>{many && <th scope="col">{t('pdt.c.client')}</th>}<th scope="col" className="r">{t('pdt.c.days')}</th><th scope="col" className="r">{t('pdt.c.units')}</th><th scope="col" className="r">{t('pdt.c.pay')}</th></tr></thead>
                <tbody>{p.routes.map((r) => (
                  <tr key={`${r.client}|${r.code}`}><td>{r.code ? <RoutePlate code={r.code} /> : <span className="muted">–</span>}</td>{many && <td>{clientName(r.client)}</td>}
                    <td className="r num">{f.number(r.days)}</td><td className="r num">{f.number(r.units)}</td><td className="r num">{f.money(r.payCents)}</td></tr>
                ))}</tbody>
              </table></div>
            </section>
          )}

          {p.days.length > 0 && (
            <section>
              <h3 className="pdt-h">{t('pdt.days')}</h3>
              <div className="table-wrap"><table className="pdt-table">
                <thead><tr><th scope="col">{t('pdt.c.date')}</th>{many && <th scope="col">{t('pdt.c.client')}</th>}<th scope="col">{t('pdt.c.route')}</th><th scope="col" className="r">{t('pdt.c.units')}</th><th scope="col" className="r">{t('pdt.c.pay')}</th><th scope="col" className="r">{t('pdt.c.bonus')}</th><th scope="col">{t('pdt.c.state')}</th></tr></thead>
                <tbody>{p.days.map((d, i) => (
                  <tr key={i}><td>{day(d.date)}</td>{many && <td>{clientName(d.client)}</td>}<td>{d.route ?? '–'}</td>
                    <td className="r num">{f.number(d.units)}</td>
                    <td className="r num">{d.missingRate ? <span className="row" style={{ gap: 4, justifyContent: 'flex-end' }}><WarningDiamond size={14} />{f.money(d.workCents)}</span> : f.money(d.workCents)}</td>
                    <td className="r num">{d.bonusCents ? f.money(d.bonusCents) : '–'}</td>
                    <td><Pill tone={STATE_TONE[d.state]}>{t(STATE_KEY[d.state])}</Pill></td></tr>
                ))}</tbody>
              </table></div>
            </section>
          )}

          <section>
            <h3 className="pdt-h">{t('pdt.extras')}</h3>
            {p.extras.length === 0 ? <p className="muted" style={{ margin: 0 }}>{t('pdt.noExtras')}</p> : (
              <div className="table-wrap"><table className="pdt-table">
                <thead><tr><th scope="col">{t('pdt.c.date')}</th>{many && <th scope="col">{t('pdt.c.client')}</th>}<th scope="col">{t('pdt.c.job')}</th><th scope="col" className="r">{t('pdt.c.pay')}</th><th scope="col">{t('pdt.c.state')}</th></tr></thead>
                <tbody>{p.extras.map((x, i) => (
                  <tr key={i}><td>{day(x.date)}</td>{many && <td>{clientName(x.client)}</td>}
                    <td>{serviceLabel({ name: x.service, nameEs: x.serviceEs }, locale)}{x.order && <span className="muted"> · #{x.order}</span>}{x.note && <span className="sub">{x.note}</span>}</td>
                    <td className="r num">{f.money(x.payCents)}</td>
                    <td><Pill tone={STATE_TONE[x.state]}>{t(STATE_KEY[x.state])}</Pill></td></tr>
                ))}</tbody>
              </table></div>
            )}
          </section>

          {!p.contractor && (
            <section>
              <h3 className="pdt-h">{t('pdt.loans')}</h3>
              {!p.loans ? <p className="muted" style={{ margin: 0 }}>{t('pdt.noLoans')}</p> : (
                <>
                  <p style={{ margin: '0 0 8px' }}>{t('pdt.loansLine', { owed: f.money(p.loans.owedCents), given: f.money(p.loans.givenCents), repaid: f.money(p.loans.repaidCents) })}</p>
                  <div className="table-wrap"><table className="pdt-table">
                    <thead><tr><th scope="col">{t('pdt.c.given')}</th><th scope="col">{t('pdt.c.kind')}</th><th scope="col" className="r">{t('pdt.c.amount')}</th><th scope="col" className="r">{t('pdt.c.repaidHere')}</th><th scope="col" className="r">{t('pdt.c.left')}</th></tr></thead>
                    <tbody>{p.loans.items.map((l, i) => (
                      <tr key={i}><td>{f.date(l.givenOn, { day: 'numeric', month: 'short', year: 'numeric' })}</td>
                        <td>{t(`pdt.kind.${l.kind}` as MessageKey)}{l.note && <span className="sub">{l.note}</span>}</td>
                        <td className="r num">{f.money(l.amountCents)}</td><td className="r num">{l.repaidInRangeCents ? f.money(l.repaidInRangeCents) : '–'}</td><td className="r num">{f.money(Math.max(0, l.balanceCents))}</td></tr>
                    ))}</tbody>
                  </table></div>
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
