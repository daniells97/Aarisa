import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useT, type MessageKey } from '~/i18n';
import type { NeedItem } from '~/server/overview';
import type { getOverview } from '~/server/overview-fns';
import { PageHead } from './AppShell';
import { buttonClass } from './Button';
import { Icon } from './icons';
import { Figures, Panel } from './Panel';
import { WarningDiamond } from './WarningDiamond';
import { useFormat } from './format';
import { rangeText } from './payroll-text';
import { addDays } from '~/domain/dates';
import { useClientName } from './ClientNames';

type Data = Awaited<ReturnType<typeof getOverview>>;

function greeting(hour: number): MessageKey {
  return hour < 12 ? 'ov.morning' : hour < 18 ? 'ov.afternoon' : 'ov.evening';
}

/** First Monday of a month, to go from the month view back to a week in it. */
function weekStartIn(month: string) {
  const dow = new Date(`${month}-01T12:00:00Z`).getUTCDay();
  return addDays(`${month}-01`, (8 - dow) % 7);
}

/** Overview (spec 6.2). Same component on `/` (desktop) and `/week` (phone). */
export function Overview({ data, userName, hourLA, weekPath }: { data: Data; userName: string; hourLA: number; weekPath: '/' | '/week' }) {
  const t = useT();
  const f = useFormat();
  const range = rangeText(data.week, t, f);
  const n = data.needs.length;
  const m = data.month;
  const monthText = m ? f.date(`${m}-01`, { month: 'long', year: 'numeric' }) : '';
  const monthName = monthText.charAt(0).toUpperCase() + monthText.slice(1); // sentence case: "Junio de 2026"
  // A month is the weeks that start in it; the lead says which days that covers.
  const when = m ? t('ov.monthOf', { month: monthName, range, weeks: data.weeks }) : t('ov.weekOf', { range });
  const lead = n === 0 ? t('ov.leadClear', { when }) : n === 1 ? t('ov.leadOne', { when }) : t('ov.leadNeeds', { when, count: n });
  const shiftMonth = (k: number) => addDays(`${m ?? data.week.start.slice(0, 7)}-15`, k * 30).slice(0, 7);
  const first = userName.split(' ')[0] ?? userName;
  const pct = data.figures.profitChangePct;
  const max = Math.max(1, ...data.perDay.map((d) => d.total));
  const ops = data.ops;
  // "4,910 T-Force, 2,553 Hovership, 0 METRICS": each client's share of a figure.
  const split = (f1: (o: (typeof ops)[number]) => number) => ops.length > 1 ? ops.map((o) => `${f.number(f1(o))} ${o.name}`).join(', ') : undefined;
  const paid = ops.filter((o) => o.driversCents != null).map((o) => o.name);
  const later = ops.filter((o) => o.driversCents == null).map((o) => o.name);
  const owedNote = !paid.length ? undefined : later.length ? t('ov.owedNoteSome', { done: paid.join(', '), later: later.join(', ') }) : paid.join(', ');
  const profitOf = data.figures.profitOf.length < ops.length ? data.figures.profitOf.join(', ') : '';
  const owedFull = owedNote && data.figures.paidCents ? `${owedNote} · ${t('ov.paidOf', { amount: f.money(data.figures.paidCents) })}` : data.figures.paidCents ? t('ov.paidOf', { amount: f.money(data.figures.paidCents) }) : owedNote;
  return (
    <>
      <PageHead title={t(greeting(hourLA), { name: first })} lead={lead}
        actions={
          <div className="row">
            <nav className="seg" aria-label={t('ov.periodKind')}>
              <Link to={weekPath} search={{ week: m ? weekStartIn(m) : data.week.start }} aria-current={m ? undefined : 'page'}>{t('ov.byWeek')}</Link>
              <Link to={weekPath} search={{ month: m ?? data.week.start.slice(0, 7) }} aria-current={m ? 'page' : undefined}>{t('ov.byMonth')}</Link>
            </nav>
            {m ? (
              <div className="week-nav">
                <Link to={weekPath} search={{ month: shiftMonth(-1) }} aria-label={t('ov.prevMonth')}><Icon name="chevronLeft" width={18} height={18} /></Link>
                <span className="num">{monthName}</span>
                <Link to={weekPath} search={{ month: shiftMonth(1) }} aria-label={t('ov.nextMonth')}><Icon name="chevronRight" width={18} height={18} /></Link>
              </div>
            ) : (
              <div className="week-nav">
                <Link to={weekPath} search={{ week: addDays(data.week.start, -7) }} aria-label={t('hs.prevWeek')}><Icon name="chevronLeft" width={18} height={18} /></Link>
                <span className="num">{f.date(data.week.start, { month: 'short', day: 'numeric' })} – {f.date(data.week.end, { month: 'short', day: 'numeric' })}</span>
                <Link to={weekPath} search={{ week: addDays(data.week.start, 7) }} aria-label={t('hs.nextWeek')}><Icon name="chevronRight" width={18} height={18} /></Link>
              </div>
            )}
          </div>
        } />

      <Panel title={t('ov.needsTitle')} id="needs">
        {n === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('ov.allClear')}</p> : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {data.needs.map((item, i) => <Need key={i} item={item} />)}
          </ul>
        )}
      </Panel>

      {(data.ledger.notes.length > 0 || data.ledger.owedCents > 0) && (
        <Panel title={t('ov.notesTitle')} id="driver-notes"
          aside={<Link to="/settings/rates" search={{ tab: 'drivers' }} className={buttonClass('secondary', 'sm')}>{t('ov.notesAll')}</Link>}>
          <div className="panel-body stack">
            {data.ledger.owedCents > 0 && <p style={{ margin: 0 }}>{t(data.ledger.owing === 1 ? 'ov.owedLoansOne' : 'ov.owedLoans', { amount: f.money(data.ledger.owedCents), count: data.ledger.owing })}</p>}
            {data.ledger.notes.length > 0 && (
              <ul className="note-list">
                {data.ledger.notes.map((n) => (
                  <li key={n.id}><span><strong>{n.name}</strong>: {n.body}<span className="sub">{f.dateTime(n.at)}</span></span></li>
                ))}
              </ul>
            )}
          </div>
        </Panel>
      )}

      <Panel>
        <Figures items={[
          { label: t('ov.packages'), value: f.number(data.figures.packages), note: split((o) => o.units) },
          { label: t('ov.routeDays'), value: f.number(data.figures.routeDays), note: split((o) => o.routeDays) },
          { label: t('ov.drivers'), value: f.number(data.figures.drivers), note: split((o) => o.drivers) },
          ...(data.showMoney && data.figures.revenueCents != null ? [{ label: profitOf ? t('ov.revenueOf', { client: profitOf }) : t('ov.revenue'), value: f.money(data.figures.revenueCents) }] : []),
          { label: t('ov.owed'), value: f.money(data.figures.owedCents), note: owedFull },
          { label: t('ov.bonuses'), value: f.money(data.figures.bonusCents) },
          ...(data.showMoney ? [{
            label: profitOf ? t('ov.profitOf', { client: profitOf }) : t('ov.profitAll'),
            value: <span className={(data.figures.profitCents ?? 0) < 0 ? 'neg' : undefined}>{f.money(data.figures.profitCents)}</span>,
            note: pct == null ? undefined : pct === 0 ? t(m ? 'ov.sameMonth' : 'ov.same') : t(pct > 0 ? (m ? 'ov.upMonth' : 'ov.up') : (m ? 'ov.downMonth' : 'ov.down'), { pct: Math.abs(pct) }),
          }] : []),
        ]} />
      </Panel>

      <div className="grid-2" style={{ alignItems: 'start' }}>
        <Panel title={t('ov.byDay')} id="by-day">
          <div className="panel-body">
            <div className={m ? 'bars bars-month' : 'bars'} aria-hidden="true">
              {data.perDay.map((d) => (
                <div key={d.date} className="bar-col">
                  {!m && <span className="num bar-label">{d.total ? f.number(d.total) : ''}</span>}
                  <span className="bar-stack">
                    {ops.map((o, i) => (d.byOp[o.code] ?? 0) > 0 && <span key={o.code} className="bar-seg" style={{ height: `${Math.round(((d.byOp[o.code] ?? 0) / max) * 150)}px`, background: chartColor(i) }} />)}
                  </span>
                  <span className="bar-day">{m ? (d.date.endsWith('-01') || Number(d.date.slice(8)) % 7 === 1 ? Number(d.date.slice(8)) : '') : f.date(d.date, { weekday: 'short' })}</span>
                </div>
              ))}
            </div>
            <p className="legend">{ops.map((o, i) => <span key={o.code} className="legend-item"><span className="swatch" aria-hidden="true" style={{ background: chartColor(i) }} />{o.name}</span>)}</p>
            <div className="visually-hidden"><table>
              <caption>{t('ov.byDayCaption')}</caption>
              <thead><tr><th scope="col">{t('ov.day')}</th>{ops.map((o) => <th key={o.code} scope="col">{o.name}</th>)}</tr></thead>
              <tbody>{data.perDay.map((d) => <tr key={d.date}><th scope="row">{f.date(d.date, { weekday: 'long', month: 'long', day: 'numeric' })}</th>{ops.map((o) => <td key={o.code}>{d.byOp[o.code] ?? 0}</td>)}</tr>)}</tbody>
            </table></div>
          </div>
        </Panel>
        <Panel title={t('ov.eachOp')} id="ops">
          {ops.map((o) => (
            <div key={o.code} className="op-block">
              <div className="row" style={{ justifyContent: 'space-between' }}><strong>{o.name}</strong><span className="muted">{t(o.payCycle === 'biweekly' ? 'ov.biweekly' : 'ov.weekly')}</span></div>
              <dl className="op-figures">
                {o.kind === 'report_code' ? (
                  <>
                    {data.showMoney && <div><dt>{t('ov.revenue')}</dt><dd className="num">{f.money(o.revenueCents)}</dd></div>}
                    <div><dt>{t('ov.packages')}</dt><dd className="num">{f.number(o.units)}</dd></div>
                    <div><dt>{t('ov.driversCost')}</dt><dd className="num">{f.money(o.driversCents)}</dd></div>
                    <div><dt>{t('ov.bonuses')}</dt><dd className="num">{f.money(o.bonusCents)}</dd></div>
                    <div><dt>{t('ov.drivers')}</dt><dd className="num">{f.number(o.drivers)}</dd></div>
                    {data.showMoney && <div><dt>{t('hs.profit')}</dt><dd className="num">{f.money(o.profitCents)}</dd></div>}
                  </>
                ) : (
                  <>
                    <div><dt>{t('ov.pieces')}</dt><dd className="num">{f.number(o.units)}</dd></div>
                    <div><dt>{t('ov.routeDays')}</dt><dd className="num">{f.number(o.routeDays)}</dd></div>
                    <div><dt>{t('ov.drivers')}</dt><dd className="num">{f.number(o.drivers)}</dd></div>
                    <div><dt>{t('ov.driversCost')}</dt><dd className="num">{o.driversCents ? f.money(o.driversCents) : <span className="muted" style={{ font: '400 14px var(--font)' }}>{t('ov.tforceProfitLater')}</span>}</dd></div>
                    {o.bonusCents != null && <div><dt>{t('ov.bonuses')}</dt><dd className="num">{f.money(o.bonusCents)}</dd></div>}
                    {data.showMoney && o.revenueCents != null && <div><dt>{t('ov.revenue')}</dt><dd className="num">{f.money(o.revenueCents)}</dd></div>}
                    {data.showMoney && o.profitCents != null && <div><dt>{t('hs.profit')}</dt><dd className="num">{f.money(o.profitCents)}</dd></div>}
                  </>
                )}
              </dl>
              <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>{t(o.settlementKind === 'invoice' ? 'ov.termsInvoice' : 'ov.termsDays', { days: o.termsDays })}</p>
            </div>
          ))}
        </Panel>
      </div>
    </>
  );
}

/** Bar and legend color of the i-th client: T-Force and Hovership keep theirs, clients added later get the next ones. */
function chartColor(i: number) {
  return `var(--chart-${['tforce', 'hovership', 'c3', 'c4', 'c5', 'c6'][i % 6]})`;
}

function Need({ item }: { item: NeedItem }) {
  const t = useT();
  const clientName = useClientName();
  const f = useFormat();
  let title: ReactNode, body: ReactNode, action: ReactNode;
  switch (item.kind) {
    case 'tforce_exceptions':
      title = t('ov.tforceExceptions', { count: item.count, client: item.client });
      body = t('ov.tforceExceptionsBody', { client: item.client });
      action = <Link className={buttonClass('primary', 'sm')} to="/tforce/week/$weekId" params={{ weekId: item.week }} search={{ op: item.op }}>{t('ov.review')}</Link>;
      break;
    case 'older_open':
      title = t(item.count === 1 ? 'ov.olderOpenOne' : 'ov.olderOpen', { count: item.count, client: item.client });
      body = t('ov.olderOpenBody', { date: f.date(item.before, { month: 'short', day: 'numeric' }) });
      action = <Link className={buttonClass('primary', 'sm')} to="/reviews/pending" search={{ to: addDays(item.before, -1), client: item.operation } as never}>{t('ov.review')}</Link>;
      break;
    case 'late_payment': {
      const client = clientName(item.operation);
      const what = item.lineKind === 'invoice' && item.periodEnd ? t('st.weekEnding', { date: f.date(item.periodEnd, { month: 'short', day: 'numeric' }) })
        : item.lineKind === 'weekly_statement' && item.periodStart && item.periodEnd ? t('st.ecommerce', { start: f.date(item.periodStart, { month: 'short', day: 'numeric' }), end: f.date(item.periodEnd, { month: 'short', day: 'numeric' }) })
          : item.reference ?? '';
      title = t('ov.latePayment', { client, what });
      body = t('ov.latePaymentBody', { amount: f.money(item.missingCents), days: item.daysLate, count: item.count });
      action = <Link className={buttonClass('secondary', 'sm')} to="/settlements" search={{ line: item.lineId }}>{t('ov.open')}</Link>;
      break;
    }
    case 'unknown_codes':
      title = t('ov.unknownCodes', { count: item.count, client: item.client });
      body = t('ov.unknownCodesBody');
      action = <Link className={buttonClass('primary', 'sm')} to="/hovership/week/$weekId" params={{ weekId: item.week }} search={{ op: item.op }}>{t('ov.review')}</Link>;
      break;
    case 'missing_rates':
      title = t('ov.missingRates', { count: item.count, client: item.client });
      body = t('ov.missingRatesBody');
      action = <Link className={buttonClass('primary', 'sm')} to="/settings/rates" search={{ tab: 'rates' }}>{t('ov.addRate')}</Link>;
      break;
    case 'run_ready':
      title = t('ov.runReady', { range: rangeText(item, t, f), client: item.client });
      body = t('ov.runReadyBody', { amount: f.money(item.payCents) });
      action = <Link className={buttonClass('primary', 'sm')} to="/payroll/$runId" params={{ runId: item.runId }}>{t('ov.review')}</Link>;
      break;
    case 'run_blocked': {
      title = t('ov.runBlocked', { range: rangeText(item, t, f), client: item.client });
      const [kind, weeks] = item.reason.split(':');
      body = kind === 'missing_report'
        ? t('pay.blocker.missing_report', { weeks: (weeks ?? '').split(',').map((w) => f.date(w, { month: 'long', day: 'numeric' })).join(', ') })
        : t(`pay.blocker.${kind}` as MessageKey, { count: weeks ?? '' });
      action = <Link className={buttonClass('secondary', 'sm')} to="/payroll/$runId" params={{ runId: item.runId }}>{t('ov.open')}</Link>;
      break;
    }
    case 'lost_day':
      title = t('ov.lostDay', { name: item.name, client: item.client });
      body = t('ov.lostDayBody', { bonus: f.money(item.bonusCents), packages: item.packages, margin: f.money(item.marginCents), count: item.count });
      action = <Link className={buttonClass('secondary', 'sm')} to="/hovership/week/$weekId" params={{ weekId: item.week }} search={{ op: item.op }}>{t('ov.seeDay')}</Link>;
      break;
  }
  return (
    <li className="todo">
      <WarningDiamond />
      <div style={{ flex: 1, minWidth: 0 }}><strong>{title}</strong><span className="sub" style={{ fontSize: 14 }}>{body}</span></div>
      {action}
    </li>
  );
}
