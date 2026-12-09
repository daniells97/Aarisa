import { Link } from '@tanstack/react-router';
import { useT } from '~/i18n';
import type { getHistoryMoney } from '~/server/history-fns';
import { Figures, Panel } from './Panel';
import { Pill } from './Pill';
import { useFormat } from './format';
import { useClientName } from './ClientNames';
import { coversText, statusPill } from './settlement-text';
import { statusTone } from './payroll-text';

type Money = NonNullable<Awaited<ReturnType<typeof getHistoryMoney>>>;
type Pay = NonNullable<Money['person']>;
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

/**
 * Payments to drivers in the history (client request, Dec 9 2026): every payment whose dates touch the period,
 * with its state and who approved it. With a person picked, what that person earned and was paid instead.
 */
export function PaymentsTab({ money }: { money: Money }) {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  const short = (d: string) => f.date(d, { month: 'short', day: 'numeric' });
  if (money.person) return <PayPanel pay={money.person} />;
  const p = money.payments;
  return (
    <Panel title={t('hi.m.payTitle')} id="payments">
      <Figures items={[
        { label: t('hi.m.paid'), value: f.money(p.paidCents) },
        { label: t('hi.m.toPay'), value: f.money(p.toPayCents), note: t('hi.m.toPayNote') },
        { label: t('hi.m.open'), value: f.money(p.openCents), note: t('hi.m.openNote') },
      ]} />
      {p.runs.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.m.noPayments')}</p> : (
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">{t('hi.m.payTitle')}</caption>
            <thead><tr>
              <th scope="col">{t('hi.contract')}</th><th scope="col">{t('hi.m.dates')}</th><th scope="col">{t('hi.pay.status')}</th>
              <th scope="col">{t('hi.m.approvedBy')}</th><th scope="col" className="r">{t('ov.bonuses')}</th><th scope="col" className="r">{t('hi.pay.total')}</th>
            </tr></thead>
            <tbody>
              {p.runs.map((r) => (
                <tr key={r.runId}>
                  <td>{clientName(r.operation)}</td>
                  <td className="num"><Link to="/payroll/$runId" params={{ runId: r.runId }}>{short(r.start)} – {short(r.end)}</Link></td>
                  <td><Pill tone={statusTone[r.status as keyof typeof statusTone] ?? 'waiting'}>{t(`pay.status.${r.status}` as 'pay.status.paid')}</Pill>
                    {r.paidAt && <span className="sub">{t('hi.m.paidOn', { date: short(r.paidAt.slice(0, 10)) })}</span>}</td>
                  <td>{r.approvedBy ? <>{r.approvedBy}{r.approvedAt && <span className="sub">{short(r.approvedAt.slice(0, 10))}</span>}</> : <span className="muted">–</span>}</td>
                  <td className="r num">{r.bonusCents ? f.money(r.bonusCents) : '–'}</td>
                  <td className="r num"><strong>{f.money(r.payCents)}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="panel-body muted" style={{ margin: 0, fontSize: 13.5 }}>{t('hi.m.payHint')}</p>
    </Panel>
  );
}

/**
 * Money from clients in the history (client request, Dec 9 2026): what each client owes for work in the period,
 * what it paid, what's missing and late, and the payments that arrived in those dates.
 */
export function CollectionsTab({ money, driverPicked }: { money: Money; driverPicked: boolean }) {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  const c = money.collections;
  const short = (d: string) => f.date(d, { month: 'short', day: 'numeric' });
  return (
    <>
      <Panel title={t('hi.m.collectTitle')} id="collections">
        <Figures items={[
          { label: t('hi.m.expected'), value: f.money(c.expectedCents) },
          { label: t('hi.m.received'), value: f.money(c.receivedCents) },
          { label: t('hi.m.missing'), value: <span className={c.late > 0 ? 'neg' : undefined}>{f.money(c.missingCents)}</span>, note: c.late ? t(c.late === 1 ? 'hi.m.lateOne' : 'hi.m.late', { count: c.late }) : undefined },
        ]} />
        {driverPicked && <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.m.notByPerson')}</p>}
        {c.lines.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.m.noLines')}</p> : (
          <div className="table-wrap">
            <table>
              <caption className="visually-hidden">{t('hi.m.collectTitle')}</caption>
              <thead><tr>
                <th scope="col">{t('hi.contract')}</th><th scope="col">{t('hi.m.covers')}</th><th scope="col" className="r">{t('hi.m.expected')}</th>
                <th scope="col" className="r">{t('hi.m.received')}</th><th scope="col" className="r">{t('hi.m.missing')}</th><th scope="col">{t('hi.pay.status')}</th>
              </tr></thead>
              <tbody>
                {c.lines.map((l) => {
                  const p = statusPill(l.status, l.daysLate, t);
                  return (
                    <tr key={l.id}>
                      <td>{clientName(l.operation)}</td>
                      <td><Link to="/settlements" search={{ client: l.operation, line: l.id } as never}>{coversText(l, t, f)}</Link></td>
                      <td className="r num">{l.expectedCents == null ? <span className="muted">{t('st.unknownAmount')}</span> : f.money(l.expectedCents)}</td>
                      <td className="r num">{l.receivedCents ? f.money(l.receivedCents) : <span className="muted">{t('st.notYet')}</span>}</td>
                      <td className="r num">{l.status === 'paid' || l.missingCents == null ? '–' : f.money(l.missingCents)}</td>
                      <td><Pill tone={p.tone}>{p.label}</Pill></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <Panel title={t('hi.m.arrivedTitle')} id="received">
        {c.received.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('hi.m.noneArrived')}</p> : (
          <div className="table-wrap">
            <table>
              <caption className="visually-hidden">{t('hi.m.arrivedTitle')}</caption>
              <thead><tr><th scope="col">{t('hi.date')}</th><th scope="col">{t('hi.contract')}</th><th scope="col">{t('hi.m.reference')}</th><th scope="col" className="r">{t('hi.amount')}</th></tr></thead>
              <tbody>
                {c.received.map((r) => (
                  <tr key={r.id}>
                    <td className="num">{short(r.receivedOn)}</td>
                    <td>{clientName(r.operation)}</td>
                    <td>{[r.method, r.reference, r.note].filter(Boolean).join(' · ') || <span className="muted">–</span>}</td>
                    <td className="r num">{f.money(r.amountCents)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><th scope="row" colSpan={3}>{t('hi.m.arrivedTotal')}</th><td className="r num"><strong>{f.money(c.receivedInPeriodCents)}</strong></td></tr></tfoot>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}
