import { Fragment, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useLocale, useT, type MessageKey } from '~/i18n';
import type { getPayrollDetail } from '~/server/payroll-fns';
import { Pill, type PillTone } from './Pill';
import { RoutePlate } from './RoutePlate';
import { WarningDiamond } from './WarningDiamond';
import { serviceLabel } from './service-label';
import { useFormat } from './format';
import { useClientName } from './ClientNames';
import { bonusReasonText, PersonActions, PickBox, unitKey, unitsOf, usePick } from './PayrollActions';

type Detail = Awaited<ReturnType<typeof getPayrollDetail>>;
type Person = Detail['people'][number];
type State = Person['state'];

const STATE_TONE: Record<State, PillTone> = { not_approved: 'waiting', approved: 'warn', in_payment: 'warn', paid: 'ok' };
const STATE_KEY: Record<State, MessageKey> = { not_approved: 'pdt.st.not_approved', approved: 'pdt.st.approved', in_payment: 'pdt.st.in_payment', paid: 'pdt.st.paid' };

type SortKey = 'name' | 'routeDays' | 'units' | 'workCents' | 'bonusCents' | 'extraCents' | 'grossCents' | 'repaidCents' | 'netCents' | 'profitCents' | 'state';
const STATE_ORDER: Record<State, number> = { not_approved: 0, approved: 1, in_payment: 2, paid: 3 };

/**
 * Payroll by driver as a table (client request, Dec 16 2026): one row per person with routes, days, pieces, bonuses,
 * extra jobs, loans and net, a totals row, sorting by any column; a row opens its day-by-day detail in place.
 */
export function PayrollTable({ people, data, many }: { people: Person[]; data: Detail; many: boolean }) {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  const pick = usePick();
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'name', dir: 1 });
  const [open, setOpen] = useState<Set<string>>(new Set());
  const profit = people.some((p) => p.profitCents != null) || !!data.money;
  const value = (p: Person, k: SortKey) => (k === 'name' ? p.name : k === 'state' ? STATE_ORDER[p.state] : k === 'profitCents' ? p.profitCents ?? -Infinity : p[k]);
  const rows = [...people].sort((a, b) => {
    const x = value(a, sort.key), y = value(b, sort.key);
    return (typeof x === 'string' ? x.localeCompare(y as string) : (x as number) - (y as number)) * sort.dir;
  });
  const allOpen = rows.length > 0 && rows.every((p) => open.has(p.key));
  const toggle = (k: string) => setOpen((s) => { const n = new Set(s); (n.has(k) ? n.delete(k) : n.add(k)); return n; });
  const sum = (k: 'routeDays' | 'units' | 'workCents' | 'bonusCents' | 'extraCents' | 'grossCents' | 'repaidCents' | 'netCents') => rows.reduce((s, p) => s + p[k], 0);
  const cols = 12 + (many ? 1 : 0) + (profit ? 1 : 0) + (pick.on ? 1 : 0);

  const Th = ({ k, label, num }: { k: SortKey; label: string; num?: boolean }) => {
    const on = sort.key === k;
    return (
      <th scope="col" className={num ? 'r' : undefined} aria-sort={on ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
        <button type="button" className="pt-sort" onClick={() => setSort((s) => ({ key: k, dir: s.key === k ? (s.dir === 1 ? -1 : 1) : (k === 'name' ? 1 : -1) }))}>
          {label}<span aria-hidden="true" className="pt-arrow">{on ? (sort.dir === 1 ? '▲' : '▼') : ''}</span>
        </button>
      </th>
    );
  };

  return (
    <div className="pt">
      <div className="pt-tools">
        <button type="button" className="linklike" onClick={() => setOpen(allOpen ? new Set() : new Set(rows.map((p) => p.key)))}>{t(allOpen ? 'pt.closeAll' : 'pt.openAll')}</button>
      </div>
      <div className="table-wrap pt-wrap">
        <table className="pt-table">
          <thead>
            <tr>
              {pick.on && <th scope="col" className="pick-col"><span className="visually-hidden">{t('pdt.c.pick')}</span></th>}
              <Th k="name" label={t('pt.driver')} />
              {/* Status right after the name, so it's in sight without scrolling sideways (Dec 16 2026). */}
              <Th k="state" label={t('pdt.c.state')} />
              {many && <th scope="col">{t('pdt.c.client')}</th>}
              <th scope="col">{t('pdt.c.route')}</th>
              <Th k="routeDays" label={t('pdt.c.days')} num />
              <Th k="units" label={t('pdt.c.units')} num />
              <Th k="workCents" label={t('sb.routes')} num />
              <Th k="bonusCents" label={t('pdt.f.bonus')} num />
              <Th k="extraCents" label={t('pdt.f.extras')} num />
              <Th k="grossCents" label={t('kpi.earned')} num />
              <Th k="repaidCents" label={t('kpi.loans')} num />
              <th scope="col" className="r">{t('pt.owes')}</th>
              <Th k="netCents" label={t('kpi.net')} num />
              {profit && <Th k="profitCents" label={t('kpi.profit')} num />}
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const isOpen = open.has(p.key);
              const codes = p.routes.filter((r) => r.code);
              return (
                <Fragment key={p.key}>
                  <tr className={isOpen ? 'pt-row open' : 'pt-row'}>
                    {pick.on && <td className="pick-col"><PickBox data={data} units={unitsOf(p)} label={t('pick.person', { name: p.name })} /></td>}
                    <th scope="row" className="pt-name">
                      <button type="button" aria-expanded={isOpen} onClick={() => toggle(p.key)}>
                        <span aria-hidden="true" className="pt-chev">{isOpen ? '▾' : '▸'}</span>
                        <span><strong>{p.name}</strong>{p.contractor && <span className="sub">{t('pdt.contractor')}</span>}</span>
                      </button>
                    </th>
                    <td><Pill tone={STATE_TONE[p.state]}>{t(STATE_KEY[p.state])}</Pill></td>
                    {many && <td>{p.clients.map(clientName).join(', ')}</td>}
                    <td className="pt-codes">{codes.slice(0, 2).map((r) => <RoutePlate key={`${r.client}${r.code}`} code={r.code} size="sm" />)}{codes.length > 2 && <span className="muted"> +{codes.length - 2}</span>}</td>
                    <td className="r num">{f.number(p.routeDays)}</td>
                    <td className="r num">{f.number(p.units)}</td>
                    <td className="r num">{p.missingRateDays > 0 && <WarningDiamond size={14} />}{f.money(p.workCents)}</td>
                    <td className="r num">{p.bonusCents ? f.money(p.bonusCents) : '–'}</td>
                    <td className="r num">{p.extraCents ? f.money(p.extraCents) : '–'}</td>
                    <td className="r num">{f.money(p.grossCents)}</td>
                    <td className="r num">{p.repaidCents ? f.money(-p.repaidCents) : '–'}</td>
                    <td className="r num">{p.loans?.owedCents ? f.money(p.loans.owedCents) : '–'}</td>
                    <td className={p.netCents < 0 ? 'r num strong neg' : 'r num strong'}>{f.money(p.netCents)}</td>
                    {profit && <td className={p.profitCents != null && p.profitCents < 0 ? 'r num neg' : 'r num'}>{p.profitCents != null ? f.money(p.profitCents) : '–'}</td>}
                  </tr>
                  {isOpen && (
                    <tr className="pt-detail-row">
                      <td colSpan={cols}><PersonDetail p={p} data={data} many={many} /></td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              {pick.on && <td />}
              <th scope="row">{t('pt.total', { count: f.number(rows.length) })}</th>
              <td />
              {many && <td />}
              <td />
              <td className="r num">{f.number(sum('routeDays'))}</td>
              <td className="r num">{f.number(sum('units'))}</td>
              <td className="r num">{f.money(sum('workCents'))}</td>
              <td className="r num">{f.money(sum('bonusCents'))}</td>
              <td className="r num">{f.money(sum('extraCents'))}</td>
              <td className="r num">{f.money(sum('grossCents'))}</td>
              <td className="r num">{f.money(sum('repaidCents') ? -sum('repaidCents') : 0)}</td>
              <td className="r num">{f.money(rows.reduce((s, p) => s + (p.loans?.owedCents ?? 0), 0))}</td>
              <td className="r num strong">{f.money(sum('netCents'))}</td>
              {profit && <td className="r num">{rows.every((p) => p.profitCents != null) ? f.money(rows.reduce((s, p) => s + (p.profitCents ?? 0), 0)) : '–'}</td>}
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

/** One person's day by day, extra jobs, per-route totals and loans, inside the table. */
function PersonDetail({ p, data, many }: { p: Person; data: Detail; many: boolean }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const clientName = useClientName();
  const pick = usePick();
  const units = unitsOf(p);
  const unitOf = (client: string, date: string) => (p.payeeId ? units.filter((u) => u.key === unitKey(client, date, p.payeeId!)) : []);
  const day = (d: string) => f.date(d, { weekday: 'short', day: 'numeric', month: 'short' });
  return (
    <div className="pt-detail">
      <PersonActions p={p} data={data} />
      {p.days.length > 0 && (
        <table className="pt-days">
          <thead><tr>
            {pick.on && <th scope="col" className="pick-col"><span className="visually-hidden">{t('pdt.c.pick')}</span></th>}
            <th scope="col">{t('pdt.c.date')}</th>{many && <th scope="col">{t('pdt.c.client')}</th>}<th scope="col">{t('pdt.c.route')}</th>
            <th scope="col" className="r">{t('pdt.c.units')}</th><th scope="col" className="r">{t('pdt.c.pay')}</th><th scope="col" className="r">{t('pdt.c.bonus')}</th><th scope="col">{t('pdt.c.state')}</th>
          </tr></thead>
          <tbody>
            {p.days.map((d, i) => (
              <tr key={i}>
                {pick.on && <td className="pick-col"><PickBox data={data} units={unitOf(d.client, d.date)} label={t('pick.day', { day: day(d.date) })} /></td>}
                <td>{day(d.date)}</td>{many && <td>{clientName(d.client)}</td>}<td>{d.route ?? '–'}</td>
                <td className="r num">{f.number(d.units)}</td>
                <td className="r num">{d.missingRate && <WarningDiamond size={14} />}{f.money(d.workCents)}</td>
                <td className="r num">{d.bonusCents ? <>{f.money(d.bonusCents)}{d.bonusReason && <span className="sub">{bonusReasonText(t, d.bonusReason)}</span>}</> : '–'}</td>
                <td><span className={`pdt-dot st-${d.state}`}>{t(STATE_KEY[d.state])}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="pt-facts">
        {p.routes.length > 0 && (
          <div>
            <h4>{t('pt.byRoute')}</h4>
            <ul>{p.routes.map((r) => (
              <li key={`${r.client}|${r.code}`}>{r.code ? <RoutePlate code={r.code} size="sm" /> : '–'}{many && ` ${clientName(r.client)}`} · {t('pdt.line', { days: f.number(r.days), units: f.number(r.units) })} · <span className="num">{f.money(r.payCents)}</span></li>
            ))}</ul>
          </div>
        )}
        <div>
          <h4>{t('pdt.extras')}</h4>
          {p.extras.length === 0 ? <p className="muted">{t('pdt.noExtras')}</p> : <ul>{p.extras.map((x, i) => (
            <li key={i}>
              {pick.on && <PickBox data={data} units={unitOf(x.client, x.date)} label={t('pick.day', { day: day(x.date) })} />}
              {day(x.date)} · {serviceLabel({ name: x.service, nameEs: x.serviceEs }, locale)}{x.order && ` #${x.order}`}{x.note && <span className="muted"> · {x.note}</span>} · <span className="num">{f.money(x.payCents)}</span>
            </li>
          ))}</ul>}
        </div>
        {!p.contractor && (
          <div>
            <h4>{t('pdt.loans')}</h4>
            {!p.loans ? <p className="muted">{t('pdt.noLoans')}</p> : <ul>{p.loans.items.map((l) => (
              <li key={l.id}>{t(`pdt.kind.${l.kind}` as MessageKey)} · {f.date(l.givenOn, { day: 'numeric', month: 'short' })} · {f.money(l.amountCents)}
                {l.repaidInRangeCents ? ` · ${t('pdt.mark.repaid', { amount: f.money(l.repaidInRangeCents) })}` : ''} · {t('pt.left', { amount: f.money(Math.max(0, l.balanceCents)) })}</li>
            ))}</ul>}
          </div>
        )}
      </div>
      {p.driverId && <Link to="/history" search={{ period: 'range', from: data.from, to: data.to, driver: p.driverId, view: 'pay' } as never}>{t('pdt.inHistory')}</Link>}
    </div>
  );
}
