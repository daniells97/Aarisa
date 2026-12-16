import { Fragment, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useLocale, useT, type MessageKey } from '~/i18n';
import type { getPaymentStatement, getRun } from '~/server/payroll-fns';
import { markPaid, markPersonPaid, unmarkPersonPaid } from '~/server/payroll-fns';
import { Button, buttonClass } from './Button';
import { Dialog } from './Dialog';
import { FormError, TextField } from './Field';
import { Panel } from './Panel';
import { Pill } from './Pill';
import { serviceLabel } from './service-label';
import { useFormat } from './format';
import { useToast } from './Toast';
import { bonusReasonText } from './PayrollActions';

type Run = Awaited<ReturnType<typeof getRun>>;
type Statement = Awaited<ReturnType<typeof getPaymentStatement>>;
type Person = Statement['people'][number];
const METHODS = ['zelle', 'transfer', 'cash', 'check', 'other'] as const;
type Method = (typeof METHODS)[number];
type Show = 'all' | 'unpaid' | 'paid';
/** Receipts per driver are hidden for now (client request, Dec 16 2026); the page stays at /receipt/<runId>. */
const SHOW_RECEIPTS = false;

/**
 * An approved payment, person by person (client request, Dec 16 2026): what each one earned, what was taken back
 * for loans and what to transfer; each is marked paid on their own (how, and a reference), with "Mark all" for
 * when everyone is paid at once. A row opens everything that makes the amount; "Receipt" is that person's page.
 */
export function PaymentPeople({ run, statement }: { run: Run; statement: Statement }) {
  const t = useT();
  const f = useFormat();
  const [show, setShow] = useState<Show>('all');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [paying, setPaying] = useState<Person | null>(null);
  const people = statement.people;
  const shown = people.filter((p) => (show === 'all' ? true : show === 'paid' ? !!p.paid : !p.paid));
  const sum = (xs: Person[], fn: (p: Person) => number) => xs.reduce((s, p) => s + fn(p), 0);
  const paidCents = sum(people.filter((p) => p.paid), (p) => p.netCents);
  const net = sum(people, (p) => p.netCents);
  const toggle = (k: string) => setOpen((s) => { const n = new Set(s); (n.has(k) ? n.delete(k) : n.add(k)); return n; });
  const canPay = run.canEditPaid;
  const tiles = [
    { label: t('kpi.earned'), value: f.money(sum(people, (p) => p.earnedCents)) },
    { label: t('kpi.loans'), value: f.money(-sum(people, (p) => p.loansCents)) },
    { label: t('kpi.net'), value: f.money(net) },
    { label: t('kpi.paid'), value: f.money(paidCents), sub: t('up.progress', { paid: f.number(people.filter((p) => p.paid).length), total: f.number(people.length) }) },
    { label: t('pp.left'), value: f.money(net - paidCents) },
  ];
  return (
    <>
      <Panel>
        <dl className="kpi-row" style={{ borderTop: 0 }}>
          {tiles.map((x) => <div key={x.label} className="kpi"><dt>{x.label}</dt><dd className="num">{x.value}</dd>{x.sub && <dd className="kpi-sub">{x.sub}</dd>}</div>)}
        </dl>
      </Panel>
      <Panel title={t('pay.drivers')} id="lines" aside={
        <span className="seg" role="group" aria-label={t('pp.show')}>
          {(['all', 'unpaid', 'paid'] as const).map((k) => (
            <button key={k} type="button" aria-pressed={show === k} className={show === k ? 'on' : ''} onClick={() => setShow(k)}>{t(`pp.show.${k}`)}</button>
          ))}
        </span>}>
        <ul className="pp-cards phone-only">
          {shown.map((p) => {
            const isOpen = open.has(p.key);
            return (
              <li key={p.key} className={isOpen ? 'pp-card open' : 'pp-card'}>
                <button type="button" className="pp-card-head" aria-expanded={isOpen} onClick={() => toggle(p.key)}>
                  <span className="pp-card-name"><strong>{p.name}</strong>
                    <span className="sub">{[p.contractor ? t('pdt.contractor') : p.code, t('pdt.line', { days: f.number(p.days), units: f.number(p.pieces) })].filter(Boolean).join(' · ')}</span></span>
                  <span className="pp-card-net num">{f.money(p.netCents)}</span>
                  <span aria-hidden="true" className="pt-chev">{isOpen ? '▴' : '▾'}</span>
                </button>
                <p className="pp-card-money">{t('kpi.earned')} <span className="num">{f.money(p.earnedCents)}</span>{p.loansCents ? <> · {t('kpi.loans')} <span className="num">{f.money(-p.loansCents)}</span></> : null}</p>
                <div className="pp-card-do">
                  <PaidCell run={run} p={p} canPay={canPay} onPay={() => setPaying(p)} />
                  {SHOW_RECEIPTS && <a className="linklike" href={`/receipt/${run.runId}?person=${encodeURIComponent(p.key)}`} target="_blank" rel="noreferrer">{t('pp.receipt')}</a>}
                </div>
                {isOpen && <Statement p={p} />}
              </li>
            );
          })}
          <li className="pp-card-total"><span>{t('pt.total', { count: f.number(shown.length) })}</span><strong className="num">{f.money(sum(shown, (p) => p.netCents))}</strong></li>
        </ul>
        <div className="table-wrap pt-wrap desktop-only">
          <table className="pt-table">
            <thead><tr>
              <th scope="col">{t('pt.driver')}</th><th scope="col" className="r">{t('pdt.c.days')}</th><th scope="col" className="r">{t('pdt.c.units')}</th>
              <th scope="col" className="r">{t('kpi.earned')}</th><th scope="col" className="r">{t('kpi.loans')}</th><th scope="col" className="r">{t('kpi.net')}</th>
              <th scope="col">{t('pp.payment')}</th>{SHOW_RECEIPTS && <th scope="col"><span className="visually-hidden">{t('pp.receipt')}</span></th>}
            </tr></thead>
            <tbody>
              {shown.map((p) => {
                const isOpen = open.has(p.key);
                return (
                  <Fragment key={p.key}>
                    <tr className={isOpen ? 'pt-row open' : 'pt-row'}>
                      <th scope="row" className="pt-name">
                        <button type="button" aria-expanded={isOpen} onClick={() => toggle(p.key)}>
                          <span aria-hidden="true" className="pt-chev">{isOpen ? '▾' : '▸'}</span>
                          <span><strong>{p.name}</strong>{(p.code || p.contractor) && <span className="sub">{p.contractor ? t('pdt.contractor') : p.code}</span>}</span>
                        </button>
                      </th>
                      <td className="r num">{f.number(p.days)}</td>
                      <td className="r num">{f.number(p.pieces)}</td>
                      <td className="r num">{f.money(p.earnedCents)}</td>
                      <td className="r num">{p.loansCents ? f.money(-p.loansCents) : '–'}</td>
                      <td className={p.netCents < 0 ? 'r num strong neg' : 'r num strong'}>{f.money(p.netCents)}</td>
                      <td><PaidCell run={run} p={p} canPay={canPay} onPay={() => setPaying(p)} /></td>
                      {SHOW_RECEIPTS && <td><a className="linklike" href={`/receipt/${run.runId}?person=${encodeURIComponent(p.key)}`} target="_blank" rel="noreferrer">{t('pp.receipt')}</a></td>}
                    </tr>
                    {isOpen && <tr className="pt-detail-row"><td colSpan={SHOW_RECEIPTS ? 8 : 7}><Statement p={p} /></td></tr>}
                  </Fragment>
                );
              })}
            </tbody>
            <tfoot><tr>
              <th scope="row">{t('pt.total', { count: f.number(shown.length) })}</th>
              <td className="r num">{f.number(sum(shown, (p) => p.days))}</td>
              <td className="r num">{f.number(sum(shown, (p) => p.pieces))}</td>
              <td className="r num">{f.money(sum(shown, (p) => p.earnedCents))}</td>
              <td className="r num">{f.money(-sum(shown, (p) => p.loansCents))}</td>
              <td className="r num strong">{f.money(sum(shown, (p) => p.netCents))}</td>
              <td colSpan={SHOW_RECEIPTS ? 2 : 1} />
            </tr></tfoot>
          </table>
        </div>
      </Panel>
      {paying && <PayDialog run={run} people={[paying]} last={people.filter((p) => !p.paid).length === 1} onClose={() => setPaying(null)} />}
    </>
  );
}

function PaidCell({ run, p, canPay, onPay }: { run: Run; p: Person; canPay: boolean; onPay: () => void }) {
  const t = useT();
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  if (p.paid) {
    const undo = async () => {
      const res = await unmarkPersonPaid({ data: { runId: run.runId, driverId: p.driverId, contractorId: p.contractorId } });
      if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
      await router.invalidate();
    };
    return (
      <span className="pp-paid">
        <Pill tone="ok">✓ {p.paid.method ? t(`ps.method.${p.paid.method}` as MessageKey) : t('pa.paid')}</Pill>
        <span className="sub">{f.date(p.paid.at.slice(0, 10), { day: 'numeric', month: 'short' })}{p.paid.reference ? ` · ${p.paid.reference}` : ''}</span>
        {canPay && p.paid.method !== 'nothing' && <button type="button" className="linklike" onClick={() => void undo()}>{t('pp.undo')}</button>}
      </span>
    );
  }
  return canPay ? <Button size="sm" variant="primary" onClick={onPay}>{t('pp.markPaid')}</Button> : <Pill tone="warn">{t('pdt.st.in_payment')}</Pill>;
}

/** Everything that makes one person's amount, from the frozen payment. */
function Statement({ p }: { p: Person }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const day = (d: string) => f.date(d, { weekday: 'short', day: 'numeric', month: 'short' });
  const svc = (x: { service: string; serviceEs: string | null; tier?: string | null }) => serviceLabel({ name: x.service, nameEs: x.serviceEs }, locale) + (x.tier ? ` · ${x.tier}` : '');
  return (
    <div className="pt-detail">
      {p.lines.length > 0 && (
        <ul className="pp-lines phone-only">{p.lines.map((l, i) => (
          <li key={i}><span><strong>{day(l.date)}</strong>{l.route && ` · ${l.route}`}<span className="sub">{svc(l)}{l.ownRate ? ` · ${t('ps.ownRate')}` : ''}</span></span>
            <span className="num">{f.number(l.pieces)} × {f.money(l.rateCents)}<strong>{f.money(l.payCents)}</strong></span></li>
        ))}</ul>
      )}
      {p.lines.length > 0 && (
        <table className="pt-days desktop-only">
          <thead><tr><th scope="col">{t('pdt.c.date')}</th><th scope="col">{t('pdt.c.route')}</th><th scope="col">{t('ps.service')}</th>
            <th scope="col" className="r">{t('pdt.c.units')}</th><th scope="col" className="r">{t('ps.rate')}</th><th scope="col" className="r">{t('pdt.c.amount')}</th></tr></thead>
          <tbody>{p.lines.map((l, i) => (
            <tr key={i}><td>{day(l.date)}</td><td>{l.route ?? '–'}</td><td>{svc(l)}{l.ownRate && <span className="sub">{t('ps.ownRate')}</span>}</td>
              <td className="r num">{f.number(l.pieces)}</td><td className="r num">{f.money(l.rateCents)}</td><td className="r num">{f.money(l.payCents)}</td></tr>
          ))}</tbody>
        </table>
      )}
      <div className="pt-facts">
        <div><h4>{t('pdt.f.bonus')}</h4>{p.bonuses.length ? <ul>{p.bonuses.map((b, i) => <li key={i}>{day(b.date)}{b.route && ` · ${b.route}`} · <span className="num">{f.money(b.amountCents)}</span>{b.reason && <span className="muted"> · {bonusReasonText(t, b.reason)}</span>}</li>)}</ul> : <p className="muted">–</p>}</div>
        <div><h4>{t('pdt.extras')}</h4>{p.extras.length ? <ul>{p.extras.map((x, i) => <li key={i}>{day(x.date)} · {svc(x)}{x.order && ` #${x.order}`} · <span className="num">{f.money(x.payCents)}</span></li>)}</ul> : <p className="muted">–</p>}</div>
        {p.corrections.length > 0 && <div><h4>{t('ps.corrections')}</h4><ul>{p.corrections.map((c, i) => <li key={i}>{c.date ? day(c.date) : ''} · <span className="num">{f.money(c.amountCents)}</span>{c.reason && <span className="muted"> · {c.reason}</span>}</li>)}</ul></div>}
        {!p.contractor && <div><h4>{t('pdt.loans')}</h4>{p.repayments.length ? <ul>{p.repayments.map((r, i) => (
          <li key={i}>{t(`pdt.kind.${r.kind}` as MessageKey)}{r.givenOn && ` · ${f.date(r.givenOn, { day: 'numeric', month: 'short' })}`} · −<span className="num">{f.money(r.takenCents)}</span>
            <span className="muted"> · {t('rc.loanLine', { before: f.money(r.beforeCents), after: f.money(r.afterCents) })}</span></li>
        ))}</ul> : <p className="muted">–</p>}</div>}
      </div>
    </div>
  );
}

/** "Mark all as paid" for the people left, the same way. */
export function MarkAllPaid({ run, people }: { run: Run; people: Person[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const left = people.filter((p) => !p.paid);
  if (!left.length && run.status !== 'approved') return null;
  return <>
    <Button variant="primary" onClick={() => setOpen(true)}>{t('pp.markAll')}</Button>
    {open && <PayDialog run={run} people={left} all last onClose={() => setOpen(false)} />}
  </>;
}

function PayDialog({ run, people, all, last, onClose }: { run: Run; people: Person[]; all?: boolean; last: boolean; onClose: () => void }) {
  const t = useT();
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  const [method, setMethod] = useState<Method | null>(null);
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const amount = people.reduce((s, p) => s + p.netCents, 0);
  const save = async () => {
    if (!all && !method) return setError(t('pp.pickMethod'));
    setBusy(true); setError(null);
    try {
      const res = all
        ? await markPaid({ data: { runId: run.runId, method, reference: reference.trim() || null } })
        : await markPersonPaid({ data: { runId: run.runId, driverId: people[0]!.driverId, contractorId: people[0]!.contractorId, method: method!, reference: reference.trim() || null } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      toast(all ? t('pay.markedPaid') : t('pp.paidToast', { name: people[0]!.name }));
      onClose();
      await router.invalidate();
    } catch { setError(t('error.generic')); } finally { setBusy(false); }
  };
  return (
    <Dialog open onClose={onClose} title={all ? t('pp.markAllTitle', { count: people.length }) : t('pp.payTitle', { name: people[0]!.name })}
      footer={<>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => void save()}>{t('pp.payDo', { amount: f.money(amount) })}</Button>
      </>}>
      <div className="stack" style={{ gap: 14 }}>
        <p style={{ margin: 0 }}>{all ? t('pp.markAllBody', { count: people.length, amount: f.money(amount) }) : t('pp.payBody', { name: people[0]!.name, amount: f.money(amount) })}</p>
        <fieldset className="pa-reasons">
          <legend>{t(all ? 'pp.methodOptional' : 'pp.method')}</legend>
          <div className="pdt-presets">
            {METHODS.map((m) => <button key={m} type="button" className={method === m ? 'chip on' : 'chip'} aria-pressed={method === m} onClick={() => setMethod(method === m ? null : m)}>{t(`ps.method.${m}` as MessageKey)}</button>)}
          </div>
        </fieldset>
        <TextField label={t('pp.reference')} value={reference} maxLength={120} onChange={(e) => setReference(e.target.value)} hint={t('pp.referenceHint')} />
        {last && <p className="notice" role="note" style={{ margin: 0 }}>{t('pp.closes')}</p>}
        <FormError>{error}</FormError>
      </div>
    </Dialog>
  );
}

