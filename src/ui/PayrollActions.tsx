import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { Link, useRouter, useRouterState } from '@tanstack/react-router';
import { useLocale, useT, type MessageKey } from '~/i18n';
import type { getPayrollDetail } from '~/server/payroll-fns';
import { approvePayment, editApprovedPayment, markPaid, saveDayBonus } from '~/server/payroll-fns';
import { getExtraJobOptions, saveExtraJob } from '~/server/extra-jobs-fns';
import { createLoan } from '~/server/ledger-fns';
import { todayLA } from '~/domain/dates';
import { Button, buttonClass } from './Button';
import { Dialog } from './Dialog';
import { FormError, SelectField, TextField } from './Field';
import { Panel } from './Panel';
import { Pill } from './Pill';
import { WarningDiamond } from './WarningDiamond';
import { centsToInput, parseAmount, useFormat } from './format';
import { serviceLabel } from './service-label';
import { useToast } from './Toast';
import { useClientName } from './ClientNames';

type Detail = Awaited<ReturnType<typeof getPayrollDetail>>;
type Payment = Detail['payments'][number];
type Person = Detail['people'][number];
type Res<T = unknown> = { ok: true; value?: T } | { ok: false; code: string };

/** Runs a server call, shows its error or a toast, and reloads the page data. */
function useAct() {
  const t = useT();
  const toast = useToast();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<Res>, ok: string) => {
    setBusy(true); setError(null);
    try {
      const res = await fn();
      if (!res.ok) { setError(t(`error.${res.code}` as MessageKey)); return false; }
      toast(ok);
      await router.invalidate();
      return true;
    } catch {
      setError(t('error.generic'));
      return false;
    } finally { setBusy(false); }
  };
  return { act, busy, error, setError };
}

/**
 * Choosing what to pay (client request, Dec 16 2026; optional, the usual button still pays the whole dates): the
 * owner ticks people or their days; each client's payment then pays only those. A unit is one person's work of
 * one day for one client (their route and the extra jobs of that day).
 */
export type Unit = { key: string; client: string; date: string; payeeId: string; cents: number; state: Person['days'][number]['state']; missingRate: boolean };
export const unitKey = (client: string, date: string, payeeId: string) => `${client}|${date}|${payeeId}`;

export function unitsOf(p: Person): Unit[] {
  if (!p.payeeId) return [];
  const map = new Map<string, Unit>();
  const add = (client: string, date: string, cents: number, state: Unit['state'], missingRate: boolean) => {
    const key = unitKey(client, date, p.payeeId!);
    const u = map.get(key) ?? { key, client, date, payeeId: p.payeeId!, cents: 0, state, missingRate: false };
    u.cents += cents;
    if (missingRate) u.missingRate = true;
    if (state === 'paid' || state === 'in_payment') u.state = state;
    map.set(key, u);
  };
  for (const d of p.days) add(d.client, d.date, d.workCents + d.bonusCents, d.state, d.missingRate);
  for (const x of p.extras) add(x.client, x.date, x.payCents, x.state, false);
  return [...map.values()];
}

/** Why a unit can't be picked: paid, no rate, or its day can't be approved (report missing, open differences). */
export function pickBlock(data: Detail, u: Unit): MessageKey | null {
  if (u.state === 'paid' || u.state === 'in_payment') return 'pick.why.paid';
  if (u.missingRate) return 'pick.why.rate';
  const pay = data.payments.find((x) => x.operation === u.client);
  if (pay?.open?.reopened && (pay.open.start !== data.from || pay.open.end !== data.to)) return 'pick.why.reopened';
  if (pay && (pay.blockers.missingReport.includes(u.date) || pay.blockers.openDates.includes(u.date))) return 'pick.why.blocked';
  return null;
}

type PickState = { on: boolean; keys: Set<string>; set: (keys: string[], value: boolean) => void; start: () => void; stop: () => void };
const PickCtx = createContext<PickState>({ on: false, keys: new Set(), set: () => {}, start: () => {}, stop: () => {} });
export const usePick = () => useContext(PickCtx);

export function PickProvider({ data, children }: { data: Detail; children: React.ReactNode }) {
  const [on, setOn] = useState(false);
  const [keys, setKeys] = useState<Set<string>>(new Set());
  // Dates or client changed, or something got paid: keep only what can still be picked.
  useEffect(() => {
    const ok = new Set(data.people.flatMap(unitsOf).filter((u) => !pickBlock(data, u)).map((u) => u.key));
    setKeys((k) => new Set([...k].filter((x) => ok.has(x))));
  }, [data]);
  const value = useMemo<PickState>(() => ({
    on, keys,
    set: (list, v) => setKeys((k) => { const n = new Set(k); for (const x of list) (v ? n.add(x) : n.delete(x)); return n; }),
    start: () => setOn(true),
    stop: () => { setOn(false); setKeys(new Set()); },
  }), [on, keys]);
  return <PickCtx.Provider value={value}>{children}</PickCtx.Provider>;
}

/** A checkbox for some units: checked when all are picked, mixed when some; disabled with the reason when none can be. */
export function PickBox({ data, units, label }: { data: Detail; units: Unit[]; label: string }) {
  const t = useT();
  const pick = usePick();
  if (!pick.on || !units.length) return null;
  const free = units.filter((u) => !pickBlock(data, u));
  const n = free.filter((u) => pick.keys.has(u.key)).length;
  const why = free.length ? null : pickBlock(data, units[0]!);
  return (
    <label className={free.length ? 'pick-box' : 'pick-box off'} title={why ? t(why) : undefined}>
      <input type="checkbox" checked={!!free.length && n === free.length} disabled={!free.length}
        ref={(el) => { if (el) el.indeterminate = n > 0 && n < free.length; }}
        onChange={(e) => pick.set(free.map((u) => u.key), e.target.checked)} />
      <span className="visually-hidden">{label}{why ? ` · ${t(why)}` : ''}</span>
    </label>
  );
}

/**
 * Each client's payment for the dates on screen (client request, Dec 9 2026): what is left to pay and one button
 * that approves the days and the payment; what stops it, with the way to fix it; the payments approved or paid,
 * with "Edit" (until it is marked paid) and "Mark as paid".
 */
export function PaymentsPanel({ data }: { data: Detail }) {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  const [approving, setApproving] = useState<{ payment: Payment; picked?: Picked } | null>(null);
  const [editing, setEditing] = useState<Payment['done'][number] | null>(null);
  const [paying, setPaying] = useState<Payment['done'][number] | null>(null);
  const pick = usePick();
  const short = (d: string) => f.date(d, { day: 'numeric', month: 'short' });
  const range = (a: string, b: string) => (a === b ? short(a) : `${short(a)} – ${short(b)}`);
  if (!data.payments.length) return null;
  return (
    <Panel id="pay-dates" title={t('pa.title')}>
      <ul className="pa-list">
        {data.payments.map((p) => {
          // A payment reopened for other dates: finish it first (approving here would move it).
          const otherOpen = p.open?.reopened && (p.open.start !== data.from || p.open.end !== data.to) ? p.open : null;
          const why = otherOpen
            ? { text: t('pa.blockReopened', { range: range(otherOpen.start, otherOpen.end) }), link: <Link className={buttonClass('secondary', 'sm')} to="/payroll" search={(prev: Record<string, unknown>) => ({ ...prev, from: otherOpen.start, to: otherOpen.end, client: p.operation }) as never}>{t('pa.goReopened')}</Link> }
            : p.blockers.openExceptions
            ? { text: t(p.blockers.openExceptions === 1 ? 'pa.blockOpenOne' : 'pa.blockOpen', { count: p.blockers.openExceptions }), link: <Link className={buttonClass('secondary', 'sm')} to="/reviews/pending" search={{ from: data.from, to: data.to, client: p.operation } as never}>{t('pa.fixDifferences')}</Link> }
            : p.blockers.missingReport.length
              ? { text: t('pa.blockReport', { days: p.blockers.missingReport.slice(0, 3).map(short).join(', ') + (p.blockers.missingReport.length > 3 ? '…' : '') }), link: <Link className={buttonClass('secondary', 'sm')} to="/reviews/pending" search={{ from: data.from, to: data.to, client: p.operation } as never}>{t('pa.uploadReport')}</Link> }
              : p.missingRate
                ? { text: t(p.missingRate === 1 ? 'pa.blockRateOne' : 'pa.blockRate', { count: p.missingRate }), link: null, rates: true }
                : null;
          // Days without the client's report (or with open differences) don't hold back the rest (Dec 16 2026):
          // the button approves the days that are ready and says which ones stay out.
          const mine = data.people.flatMap(unitsOf).filter((u) => u.client === p.operation && (u.state === 'not_approved' || u.state === 'approved'));
          const perDay = !otherOpen && !p.missingRate && (p.blockers.missingReport.length > 0 || p.blockers.openDates.length > 0)
            && (!p.blockers.openExceptions || p.blockers.openDates.length > 0);
          const ready = perDay ? mine.filter((u) => !pickBlock(data, u)) : [];
          const skipped = perDay ? [...new Set([...p.blockers.missingReport, ...p.blockers.openDates, ...mine.filter((u) => pickBlock(data, u)).map((u) => u.date)])].sort() : [];
          const partial: Picked | null = ready.length ? {
            items: ready.map((u) => ({ date: u.date, payeeId: u.payeeId })), cents: ready.reduce((s, u) => s + u.cents, 0),
            days: new Set(ready.map((u) => u.date)).size, people: new Set(ready.map((u) => u.payeeId)).size, skipped,
          } : null;
          const why2 = partial ? null : why;
          return (
            <li key={p.operation} className="pa-client">
              {/* One line per client (Dec 16 2026): what's left, a short warning, the amount and the button. */}
              {(p.unpaidDays > 0 || !p.done.length) && (
                <div className="pa-row">
                  <strong className="pa-name">{clientName(p.operation)}</strong>
                  <span className="pa-what">{p.unpaidDays
                    ? t('pa.toPayShort', { days: f.number(partial ? partial.days : p.unpaidDays), people: f.number(partial ? partial.people : p.people) })
                    : t('pa.allPaidShort')}
                    {p.open?.reopened && p.open.start === data.from && p.open.end === data.to && <span className="muted"> · {t('pa.reopenedShort')}</span>}
                  </span>
                  {partial && <span className="pa-warn"><WarningDiamond size={14} />{t(p.blockers.missingReport.length ? 'pa.leftOutReportShort' : 'pa.leftOutOpenShort', { days: skipped.map(short).join(', ') })}</span>}
                  {p.unpaidDays > 0 && why2 && <span className="pa-warn strong"><WarningDiamond size={14} />{why2.text}</span>}
                  <span className="pa-end">
                    {p.unpaidDays > 0 && why2?.link}
                    {p.unpaidDays > 0 && !pick.on && <span className="pa-amount num">{f.money(partial ? partial.cents : p.unpaidCents)}</span>}
                    {p.unpaidDays > 0 && data.owner && !why && !pick.on && <Button size="sm" variant="primary" onClick={() => setApproving({ payment: p })}>{t('pa.approve')}</Button>}
                    {partial && data.owner && !pick.on && <Button size="sm" variant="primary" onClick={() => setApproving({ payment: p, picked: partial })}>{t('pa.approveReady')}</Button>}
                  </span>
                </div>
              )}
              {p.unpaidDays > 0 && why2 && 'rates' in why2 && <MissingRates data={data} operation={p.operation} />}
              {p.done.map((d) => (
                <div key={d.runId} className="pa-row pa-done-row"
                  title={d.status === 'paid' && d.paidAt ? t('pa.paidOn', { when: f.dateTime(d.paidAt) }) : d.at ? t('pa.approvedBy', { who: d.by ?? '', when: f.dateTime(d.at) }) : undefined}>
                  <strong className="pa-name">{clientName(p.operation)}</strong>
                  <span className="pa-what">{range(d.start, d.end)}
                    {d.status === 'approved' && d.lines > 0 && <span className="muted"> · {t('up.progress', { paid: f.number(d.paidLines), total: f.number(d.lines) })}</span>}</span>
                  <Pill tone={d.status === 'paid' ? 'ok' : 'warn'}>{t(d.status === 'paid' ? 'pa.paid' : 'pdt.st.in_payment')}</Pill>
                  <span className="pa-end">
                    <span className="pa-amount num">{f.money(d.payCents)}</span>
                    {data.owner && d.status === 'approved' && d.paidLines === 0 && <Button size="sm" onClick={() => setEditing(d)}>{t('pa.edit')}</Button>}
                    {d.status === 'approved'
                      ? <Link className={buttonClass('primary', 'sm')} to="/payroll/$runId" params={{ runId: d.runId }}>{t('up.go')}</Link>
                      : <Link className={buttonClass('secondary', 'sm')} to="/payroll/$runId" params={{ runId: d.runId }}>{t('pa.see')}</Link>}
                  </span>
                </div>
              ))}
            </li>
          );
        })}
      </ul>
      {approving && <ApproveDialog data={data} payment={approving.payment} picked={approving.picked} onClose={() => setApproving(null)} />}
      {editing && <EditDialog run={editing} onClose={() => setEditing(null)} />}
      {paying && <PaidDialog run={paying} onClose={() => setPaying(null)} />}
    </Panel>
  );
}

/** "Choose what to pay", on the people list where the checkboxes are (client request, Dec 16 2026). */
export function PickToggle({ data }: { data: Detail }) {
  const t = useT();
  const pick = usePick();
  if (!data.owner || !data.payments.some((p) => p.unpaidDays > 0)) return null;
  return pick.on
    ? <Button size="sm" onClick={pick.stop}>{t('pick.stop')}</Button>
    : <Button size="sm" onClick={pick.start}>{t('pick.start')}</Button>;
}

/** While choosing: a bar fixed at the bottom with what is picked and "Pay what's picked", per client. */
export function PickBar({ data }: { data: Detail }) {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  const pick = usePick();
  const [paying, setPaying] = useState<{ payment: Payment; picked: Picked } | null>(null);
  if (!pick.on) return null;
  const units = data.people.flatMap(unitsOf).filter((u) => pick.keys.has(u.key));
  const clients = data.payments.filter((p) => units.some((u) => u.client === p.operation));
  const pickedOf = (op: string): Picked => {
    const mine = units.filter((u) => u.client === op);
    return { items: mine.map((u) => ({ date: u.date, payeeId: u.payeeId })), cents: mine.reduce((s, u) => s + u.cents, 0),
      days: new Set(mine.map((u) => u.date)).size, people: new Set(mine.map((u) => u.payeeId)).size };
  };
  return (
    <div className="pick-bar" role="region" aria-label={t('pick.start')}>
      {!clients.length && (
        <div className="pick-bar-row">
          <span className="pick-bar-what muted">{t('pick.hint')}</span>
        </div>
      )}
      {clients.map((p) => {
        const pk = pickedOf(p.operation);
        return (
          <div key={p.operation} className="pick-bar-row">
            <span className="pick-bar-what">
              {data.payments.length > 1 && <strong>{clientName(p.operation)}</strong>}
              <span>{t('pick.line', { days: f.number(pk.items.length), people: f.number(pk.people) })}</span>
            </span>
            <strong className="pick-bar-amount num">{f.money(pk.cents)}</strong>
            <Button variant="primary" onClick={() => setPaying({ payment: p, picked: pk })}>{t('pick.pay')}</Button>
          </div>
        );
      })}
      {paying && <ApproveDialog data={data} payment={paying.payment} picked={paying.picked} onClose={() => setPaying(null)} />}
    </div>
  );
}

type Picked = { items: { date: string; payeeId: string }[]; cents: number; days: number; people: number; skipped?: string[] };

function ApproveDialog({ data, payment, picked, onClose }: { data: Detail; payment: Payment; picked?: Picked; onClose: () => void }) {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  const { act, busy, error } = useAct();
  const pick = usePick();
  const earned = picked ? picked.cents : payment.unpaidCents;
  const pickedPeople = picked ? new Set(picked.items.map((i) => i.payeeId)) : null;
  // People of this client who owe (Dec 16 2026): each loan comes filled with what the person owes, never more than
  // what they earn in this payment (so nobody ends below $0); "All" and "None" set it in one tap, any amount can be typed.
  const units = data.people.flatMap(unitsOf).filter((u) => u.client === payment.operation && (u.state === 'not_approved' || u.state === 'approved')
    && (!picked || picked.items.some((i) => i.date === u.date && i.payeeId === u.payeeId)));
  const earnedOf = (p: Person) => units.filter((u) => u.payeeId === p.payeeId).reduce((s, u) => s + u.cents, 0);
  const balanceOf = (l: NonNullable<Person['loans']>['items'][number]) => Math.max(0, l.balanceCents + (data.deductedOnOpen[l.id] ?? 0));
  const owing = data.people.filter((p) => p.clients.includes(payment.operation) && p.loans && p.loans.items.some((l) => balanceOf(l) > 0)
    && (!pickedPeople || (p.payeeId && pickedPeople.has(p.payeeId))));
  const loansOf = (p: Person) => p.loans!.items.filter((l) => balanceOf(l) > 0).sort((x, y) => x.givenOn.localeCompare(y.givenOn));
  const suggest = (p: Person) => {
    let left = Math.max(0, earnedOf(p));
    return loansOf(p).map((l) => { const c = Math.min(balanceOf(l), left); left -= c; return [l.id, c ? centsToInput(c) : ''] as const; });
  };
  const anyOnOpen = owing.some((p) => loansOf(p).some((l) => data.deductedOnOpen[l.id]));
  const [amounts, setAmounts] = useState<Record<string, string>>(() => Object.fromEntries(owing.flatMap((p) => anyOnOpen
    ? loansOf(p).map((l) => [l.id, data.deductedOnOpen[l.id] ? centsToInput(data.deductedOnOpen[l.id]) : ''] as const)
    : suggest(p))));
  const centsOf = (id: string) => { const v = (amounts[id] ?? '').trim(); return v ? parseAmount(v) : 0; };
  const errorOf = (l: NonNullable<Person['loans']>['items'][number]) => {
    const c = centsOf(l.id);
    if (c === undefined || c === null) return t('pa.err.invalid');
    if (c > balanceOf(l)) return t('pa.err.over', { amount: f.money(balanceOf(l)) });
    return null;
  };
  const parsed = owing.flatMap((p) => loansOf(p).map((l) => ({ loanId: l.id, cents: centsOf(l.id) })));
  const bad = owing.some((p) => loansOf(p).some((l) => errorOf(l)));
  const deducted = parsed.reduce((s, x) => s + (x.cents ?? 0), 0);
  const short = (d: string) => f.date(d, { day: 'numeric', month: 'short', year: 'numeric' });
  const approve = async () => {
    const ok = await act(() => approvePayment({ data: {
      operation: payment.operation, from: data.from, to: data.to, expectedCents: earned,
      deductions: parsed.filter((x) => (x.cents ?? 0) > 0).map((x) => ({ loanId: x.loanId, amountCents: x.cents! })),
      ...(picked ? { items: picked.items } : {}),
    } }), t('pa.approvedToast', { client: clientName(payment.operation) }));
    if (ok) { if (picked && !picked.skipped) pick.stop(); onClose(); }
  };
  return (
    <Dialog open onClose={onClose} title={t('pa.approveTitle', { client: clientName(payment.operation) })}
      footer={<>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={busy || bad} onClick={() => void approve()}>{t('pa.approveDo', { amount: f.money(earned - deducted) })}</Button>
      </>}>
      <div className="stack" style={{ gap: 14 }}>
        <p style={{ margin: 0 }}>{picked?.skipped
          ? t('pa.readyBody', { days: f.number(picked.days), people: f.number(picked.people), left: picked.skipped.map(short).join(', ') })
          : picked
          ? t('pick.body', { days: f.number(picked.items.length), people: f.number(picked.people) })
          : t('pa.approveBody', { start: short(data.from), end: short(data.to), days: f.number(payment.unpaidDays), people: f.number(payment.people) })}</p>
        <dl className="pa-sum">
          <div><dt>{t('pa.earned')}</dt><dd className="num">{f.money(earned)}</dd></div>
          <div><dt>{t('pa.loansBack')}</dt><dd className="num">{deducted ? f.money(-deducted) : f.money(0)}</dd></div>
          <div className="strong"><dt>{t('pa.toPay')}</dt><dd className="num">{f.money(earned - deducted)}</dd></div>
        </dl>
        {!picked && payment.noCode.length > 0 && (
          <p className="notice" role="note" style={{ margin: 0 }}><WarningDiamond size={18} />
            <span>{t(payment.noCode.length === 1 ? 'ad.noCodeBodyOne' : 'ad.noCodeBody', { count: payment.noCode.length })} {payment.noCode.map((p) => p.name).join(', ')}</span></p>
        )}
        {owing.length > 0 && (
          <section className="stack" style={{ gap: 8 }}>
            <h3 className="pdt-h" style={{ margin: 0 }}>{t('pa.loansTitle')}</h3>
            <p className="muted" style={{ margin: 0, fontSize: 14 }}>{t('pa.loansHint')}</p>
            {owing.map((p) => {
              const take = loansOf(p).reduce((s, l) => s + (centsOf(l.id) ?? 0), 0);
              const net = earnedOf(p) - take;
              return (
                <div key={p.key} className="pa-owe">
                  <div className="pa-owe-head">
                    <span><strong>{p.name}</strong>
                      <span className="sub">{t('pa.earnsOwes', { earns: f.money(earnedOf(p)), owes: f.money(loansOf(p).reduce((s, l) => s + balanceOf(l), 0)) })}</span></span>
                  </div>
                  {loansOf(p).map((l) => {
                    const err = errorOf(l);
                    return (
                      <div key={l.id} className="pa-loan">
                        <span className="sub">{t(`pdt.kind.${l.kind}` as MessageKey)} · {f.date(l.givenOn, { day: 'numeric', month: 'short' })} · {t('pa.owes', { amount: f.money(balanceOf(l)) })}</span>
                        <label className="visually-hidden" htmlFor={`pa-${l.id}`}>{t('pa.takeBackOf', { name: p.name })}</label>
                        <input id={`pa-${l.id}`} className="input num" inputMode="decimal" placeholder="0.00" value={amounts[l.id] ?? ''}
                          aria-invalid={err ? true : undefined} aria-describedby={err ? `pa-${l.id}-err` : undefined}
                          onChange={(e) => setAmounts((a) => ({ ...a, [l.id]: e.target.value }))} />
                        {err && <span id={`pa-${l.id}-err`} className="field-error pa-loan-err">{err}</span>}
                      </div>
                    );
                  })}
                  <p className={net < 0 ? 'pa-owe-net neg' : 'pa-owe-net'}>{net < 0 ? t('pa.netNegative', { amount: f.money(net) }) : t('pa.gets', { amount: f.money(net) })}</p>
                </div>
              );
            })}
          </section>
        )}
        <p className="muted" style={{ margin: 0, fontSize: 14 }}>{t('pa.afterApprove')}</p>
        {bad && <p className="field-error" role="alert" style={{ margin: 0 }}>{t('pa.err.fix')}</p>}
        <FormError>{error}</FormError>
      </div>
    </Dialog>
  );
}

function EditDialog({ run, onClose }: { run: Payment['done'][number]; onClose: () => void }) {
  const t = useT();
  const f = useFormat();
  const { act, busy, error } = useAct();
  const short = (d: string) => f.date(d, { day: 'numeric', month: 'short' });
  return (
    <Dialog open onClose={onClose} title={t('pa.editTitle')}
      footer={<>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => void act(() => editApprovedPayment({ data: { runId: run.runId } }), t('pa.editedToast')).then((ok) => ok && onClose())}>{t('pa.editDo')}</Button>
      </>}>
      <p style={{ marginTop: 0 }}>{t('pa.editBody', { range: `${short(run.start)} – ${short(run.end)}` })}</p>
      <FormError>{error}</FormError>
    </Dialog>
  );
}

function PaidDialog({ run, onClose }: { run: Payment['done'][number]; onClose: () => void }) {
  const t = useT();
  const f = useFormat();
  const { act, busy, error } = useAct();
  return (
    <Dialog open onClose={onClose} title={t('pa.paidTitle')}
      footer={<>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => void act(() => markPaid({ data: { runId: run.runId } }), t('pa.paidToast')).then((ok) => ok && onClose())}>{t('pa.paidDo')}</Button>
      </>}>
      <p style={{ marginTop: 0 }}>{t('pa.paidBody', { amount: f.money(run.payCents) })}</p>
      <FormError>{error}</FormError>
    </Dialog>
  );
}

/** "+ Bonus", "+ Extra job", "+ Loan or advance" on one person, with the dates on screen already in. */
export function PersonActions({ p, data }: { p: Person; data: Detail }) {
  const t = useT();
  const [open, setOpen] = useState<'bonus' | 'extra' | 'loan' | null>(null);
  if (!data.owner) return null;
  return (
    <div className="pa-person-do">
      <Button size="sm" onClick={() => setOpen('extra')}>+ {t('pa.addExtra')}</Button>
      <Button size="sm" onClick={() => setOpen('bonus')}>+ {t('pa.addBonus')}</Button>
      {p.driverId && <Button size="sm" onClick={() => setOpen('loan')}>+ {t('pa.addLoan')}</Button>}
      {open === 'bonus' && <BonusDialog p={p} onClose={() => setOpen(null)} />}
      {open === 'extra' && <ExtraDialog p={p} data={data} onClose={() => setOpen(null)} />}
      {open === 'loan' && <LoanDialog p={p} data={data} onClose={() => setOpen(null)} />}
    </div>
  );
}

const BONUS_REASONS = ['pa.reason.hard', 'pa.reason.cover', 'pa.reason.holiday', 'pa.reason.many'] as const;

/** A bonus's reason as people read it: the imported file's own note is translated. */
export function bonusReasonText(t: ReturnType<typeof useT>, reason: string | null | undefined) {
  if (!reason) return null;
  return reason === 'From the imported file' ? t('pa.reason.file') : reason;
}

function BonusDialog({ p, onClose }: { p: Person; onClose: () => void }) {
  const t = useT();
  const f = useFormat();
  const clientName = useClientName();
  const { act, busy, error, setError } = useAct();
  // A bonus goes on a day the person worked that isn't approved yet.
  const days = p.days.filter((d) => d.state === 'not_approved');
  const locked = p.days.length - days.length;
  const [pick, setPick] = useState(days[0] ? `${days[0].client}|${days[0].date}` : '');
  const day = days.find((d) => `${d.client}|${d.date}` === pick);
  const [amount, setAmount] = useState(day?.bonusCents ? centsToInput(day.bonusCents) : '');
  const [reason, setReason] = useState(day?.bonusReason ?? '');
  const cents = parseAmount(amount);
  const save = async () => {
    if (!day) return;
    if (cents == null) return setError(t('error.invalid_amount'));
    const ok = await act(() => saveDayBonus({ data: { operation: day.client, date: day.date, ...(p.driverId ? { driverId: p.driverId } : { contractorId: p.contractorId! }), bonusCents: cents, reason: reason.trim() || null } }), t('pa.bonusSaved', { name: p.name }));
    if (ok) onClose();
  };
  return (
    <Dialog open onClose={onClose} title={t('pa.bonusTitle', { name: p.name })}
      footer={<>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        {days.length > 0 && <Button variant="primary" disabled={busy} onClick={() => void save()}>{t('pa.save')}</Button>}
      </>}>
      {days.length === 0 ? <p style={{ marginTop: 0 }}>{t('pa.bonusNoDays')}</p> : (
        <div className="stack" style={{ gap: 12 }}>
          <SelectField label={t('pa.bonusDay')} value={pick} onChange={(e) => {
            setPick(e.target.value);
            const d = days.find((x) => `${x.client}|${x.date}` === e.target.value);
            setAmount(d?.bonusCents ? centsToInput(d.bonusCents) : '');
            setReason(d?.bonusReason ?? '');
          }}>
            {days.map((d) => <option key={`${d.client}|${d.date}`} value={`${d.client}|${d.date}`}>
              {f.date(d.date, { weekday: 'short', day: 'numeric', month: 'short' })} · {clientName(d.client)}{d.route ? ` · ${d.route}` : ''}{d.bonusCents ? ` · ${t('pa.hasBonus', { amount: f.money(d.bonusCents) })}` : ''}
            </option>)}
          </SelectField>
          <TextField label={t('pa.bonusAmount')} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} hint={t('pa.bonusHint')} error={cents === undefined ? t('error.invalid_amount') : undefined} />
          <fieldset className="pa-reasons">
            <legend>{t('pa.reasonLabel')}</legend>
            <div className="pdt-presets">
              {BONUS_REASONS.map((k) => {
                const label = t(k);
                return <button key={k} type="button" className={reason === label ? 'chip on' : 'chip'} aria-pressed={reason === label} onClick={() => setReason(reason === label ? '' : label)}>{label}</button>;
              })}
            </div>
            <TextField label={t('pa.reasonOther')} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
          </fieldset>
          {locked > 0 && <p className="muted" style={{ margin: 0, fontSize: 14 }}>{t('pa.lockedDaysNote')}</p>}
        </div>
      )}
      <FormError>{error}</FormError>
    </Dialog>
  );
}

function ExtraDialog({ p, data, onClose }: { p: Person; data: Detail; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const clientName = useClientName();
  const { act, busy, error, setError } = useAct();
  const clientUuid = useMemo(() => crypto.randomUUID(), []);
  const [opts, setOpts] = useState<Awaited<ReturnType<typeof getExtraJobOptions>> | null>(null);
  const [op, setOp] = useState<string | null>(null);
  const [service, setService] = useState('');
  const [date, setDate] = useState(data.to < todayLA() ? data.to : todayLA() < data.from ? data.from : todayLA());
  const [nearRouteId, setNearRoute] = useState('');
  const [clientAmount, setClientAmount] = useState('');
  const [amount, setAmount] = useState('');
  const [order, setOrder] = useState('');
  const [note, setNote] = useState('');
  const load = async (code?: string) => {
    let o: Awaited<ReturnType<typeof getExtraJobOptions>>;
    try { o = await getExtraJobOptions({ data: { operation: code } }); } catch { return setError(t('error.generic')); }
    setOpts(o); setOp(o.operation.code); setNearRoute('');
    const first = o.services[0];
    setService(first?.code ?? ''); setAmount(centsToInput(first?.defaultDriverCents)); setClientAmount(centsToInput(first?.defaultClientCents));
  };
  // The first client this person works for that takes extra jobs; else the first one that does.
  useEffect(() => { void load(p.clients.find((c) => c !== 'hovership')); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const svc = opts?.services.find((s) => s.code === service);
  // Same as logging it from the daily operation (client request, Dec 17 2026): picking a service fills its default
  // amounts, but never over an amount someone typed.
  const pickService = (code: string) => {
    const prev = opts?.services.find((s) => s.code === service);
    const next = opts?.services.find((s) => s.code === code);
    setService(code);
    if (amount === '' || amount === centsToInput(prev?.defaultDriverCents)) setAmount(centsToInput(next?.defaultDriverCents));
    if (clientAmount === '' || clientAmount === centsToInput(prev?.defaultClientCents)) setClientAmount(centsToInput(next?.defaultClientCents));
  };
  const cents = parseAmount(amount);
  const clientCents = parseAmount(clientAmount);
  const save = async () => {
    if (!opts || !op || !svc) return;
    if (!date) return setError(t('error.invalid_date'));
    if (cents == null) return setError(t(cents === undefined ? 'error.invalid_amount' : 'error.driver_amount_required'));
    if (clientCents === undefined) return setError(t('error.invalid_amount'));
    if (svc.requiresOrderNumber && !order.trim()) return setError(t('error.order_number_required'));
    if (svc.requiresNote && !note.trim()) return setError(t('error.note_required'));
    const ok = await act(() => saveExtraJob({ data: {
      clientUuid, service, date, nearRouteId: nearRouteId || null,
      payee: p.driverId ? { driverId: p.driverId } : { contractorId: p.contractorId! },
      clientAmountCents: opts.showMoney ? clientCents ?? null : null, driverAmountCents: cents,
      orderNumber: order.trim() || null, note: note.trim() || null, operation: op,
    } }) as Promise<Res>, t('pa.extraSaved', { name: p.name }));
    if (ok) onClose();
  };
  return (
    <Dialog open onClose={onClose} title={t('pa.extraTitle', { name: p.name })}
      footer={<>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={busy || !svc} onClick={() => void save()}>{t('xj.save')}</Button>
      </>}>
      {!opts ? <p className="muted" style={{ marginTop: 0 }}>{t('pa.loading')}</p> : (
        <div className="stack xj-form" style={{ gap: 14 }}>
          {opts.contracts.length > 1 && (
            <nav className="seg" style={{ alignSelf: 'flex-start' }} aria-label={t('pdt.client')}>
              {opts.contracts.map((c) => <button key={c.code} type="button" aria-pressed={op === c.code} onClick={() => op !== c.code && void load(c.code)}>{clientName(c.code)}</button>)}
            </nav>
          )}
          {opts.services.length === 0 ? <p className="notice notice-info" style={{ margin: 0 }}>{t('xj.noServices', { client: opts.operation.name })}</p> : (
            <fieldset className="svc-toggles">
              <legend>{t('xj.service')}</legend>
              {opts.services.map((s) => <button key={s.code} type="button" aria-pressed={service === s.code} onClick={() => pickService(s.code)}>{serviceLabel(s, locale)}</button>)}
            </fieldset>
          )}
          <div className={opts.routes.length ? 'grid-2' : undefined}>
            <TextField label={t('xj.date')} type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
            {opts.routes.length > 0 && <SelectField label={t('xj.nearRoute')} value={nearRouteId} onChange={(e) => setNearRoute(e.target.value)}>
              <option value="">{t('xj.noRoute')}</option>
              {opts.routes.map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}
            </SelectField>}
          </div>
          <div className="grid-2">
            {opts.showMoney && (
              <TextField label={t('xj.clientPays', { client: opts.operation.name })} inputMode="decimal" value={clientAmount} onChange={(e) => setClientAmount(e.target.value)}
                hint={t('rates.leaveBlank')} error={clientCents === undefined ? t('error.invalid_amount') : undefined} />
            )}
            <TextField label={t('xj.payeeGets', { who: p.name })} inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} error={cents === undefined ? t('error.invalid_amount') : undefined} />
          </div>
          <TextField label={t('xj.orderNumber', { client: opts.operation.name })} required={svc?.requiresOrderNumber} value={order} onChange={(e) => setOrder(e.target.value)} autoComplete="off"
            hint={svc?.requiresOrderNumber ? `${t('xj.orderRequired')} ${t('xj.orderHint', { client: opts.operation.name })}` : t('xj.orderHint', { client: opts.operation.name })} />
          <TextField label={t('xj.note')} required={svc?.requiresNote} value={note} onChange={(e) => setNote(e.target.value)} hint={t('xj.noteHint')} />
        </div>
      )}
      <FormError>{error}</FormError>
    </Dialog>
  );
}

function LoanDialog({ p, data, onClose }: { p: Person; data: Detail; onClose: () => void }) {
  const t = useT();
  const { act, busy, error, setError } = useAct();
  const [kind, setKind] = useState<'loan' | 'advance'>('advance');
  const [amount, setAmount] = useState('');
  const [givenOn, setGivenOn] = useState(data.to < todayLA() ? data.to : todayLA());
  const [note, setNote] = useState('');
  const cents = parseAmount(amount);
  const save = async () => {
    if (!cents) return setError(t('error.invalid_amount'));
    const ok = await act(() => createLoan({ data: { driverId: p.driverId!, kind, amountCents: cents, givenOn, note: note.trim() || null } }), t('pa.loanSaved', { name: p.name }));
    if (ok) onClose();
  };
  return (
    <Dialog open onClose={onClose} title={t('pa.loanTitle', { name: p.name })}
      footer={<>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => void save()}>{t('pa.save')}</Button>
      </>}>
      <div className="stack" style={{ gap: 12 }}>
        <div className="seg" role="group" aria-label={t('pdt.c.kind')}>
          {(['advance', 'loan'] as const).map((k) => <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>{t(`pdt.kind.${k}`)}</button>)}
        </div>
        <TextField label={t('pdt.c.amount')} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} error={cents === undefined ? t('error.invalid_amount') : undefined} />
        <TextField label={t('pa.givenOn')} type="date" value={givenOn} onChange={(e) => setGivenOn(e.target.value)} />
        <TextField label={t('xj.note')} value={note} onChange={(e) => setNote(e.target.value)} />
        <p className="muted" style={{ margin: 0, fontSize: 14 }}>{t('pa.loanHint')}</p>
      </div>
      <FormError>{error}</FormError>
    </Dialog>
  );
}

/**
 * Each rate missing for the dates on screen (client request, Dec 9 2026): which service, since when, and a
 * button that opens that rate in Setup with the date already in; saving comes back here.
 */
export function MissingRates({ data, operation }: { data: Detail; operation?: string }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const clientName = useClientName();
  const here = useRouterState({ select: (s) => s.location.href });
  const list = data.missingRates.filter((m) => !operation || m.operation === operation);
  if (!list.length) return null;
  return (
    <ul className="pa-rates">
      {list.map((m) => (
        <li key={`${m.operation}|${m.serviceTypeId}|${m.tierId ?? ''}`}>
          <span>{t('pa.rateMissing', {
            service: `${serviceLabel({ name: m.service, nameEs: m.serviceEs }, locale)}${m.tier ? ` · ${m.tier}` : ''}${operation ? '' : ` (${clientName(m.operation)})`}`,
            date: f.date(m.first, { day: 'numeric', month: 'short' }), count: f.number(m.days),
          })}</span>
          {data.owner && (
            <Link className={buttonClass('secondary', 'sm')} to="/settings/rates"
              search={{ tab: 'rates', fix: m.serviceTypeId, ...(m.tierId ? { tier: m.tierId } : {}), from: m.first, back: here } as never}>{t('pa.addRate')}</Link>
          )}
        </li>
      ))}
    </ul>
  );
}
