import { useState } from 'react';
import { Link, useRouteContext, useRouter } from '@tanstack/react-router';
import { dayTabs } from './DayTabs';
import { useT, type MessageKey } from '~/i18n';
import type { getTforceWeek } from '~/server/tforce-fns';
import { notWrongCode, resolveException, resolveNoPieces } from '~/server/tforce-fns';
import { Button } from './Button';
import { RoutePlate } from './RoutePlate';
import { WarningDiamond } from './WarningDiamond';
import { useFormat } from './format';
import { CheckField, TextField } from './Field';
import { toCents } from '~/domain/money';
import { useToast } from './Toast';
import { DriverDialog, type DriverFormInput } from './DriverForm';
import { getSetup } from '~/server/setup-fns';

type Week = Awaited<ReturnType<typeof getTforceWeek>>;
type Ex = Week['exceptions'][number];

/** One open exception with the resolutions spec §5.3 allows for its type. Used on desktop and phone. */
/** The open exceptions; a "wrong driver code" pair shows as one card until someone says they're separate. */
export function ExceptionList({ items, week }: { items: Ex[]; week: Week }) {
  const [split, setSplit] = useState<Set<string>>(new Set());
  return (
    <ul className="ex-list">
      {items.filter((e) => !e.pairedWith || split.has(e.pairedWith)).map((e) => (
        <ExceptionCard key={e.id} ex={e} week={week} split={split.has(e.id)} onSplit={() => setSplit((x) => new Set(x).add(e.id))} />
      ))}
    </ul>
  );
}

export function ExceptionCard({ ex, week, split = false, onSplit }: { ex: Ex; week: Week; split?: boolean; onSplit?: () => void }) {
  const t = useT();
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  const [assigning, setAssigning] = useState(false);
  const [piecesForm, setPiecesForm] = useState<'pay_other' | 'ask_client' | null>(null);
  const [notOursForm, setNotOursForm] = useState(false);
  const [note, setNote] = useState('');
  const { session } = useRouteContext({ from: '/_app' });
  const dayOp = dayTabs(session.operations).find((x) => x.code === week.operation.code)?.op;
  const [payee, setPayee] = useState('');
  const [busy, setBusy] = useState(false);
  const day = f.date(ex.date, { weekday: 'long' });
  const dayShort = f.date(ex.date, { weekday: 'short', month: 'short', day: 'numeric' });

  const resolve = async (resolution: Parameters<typeof resolveException>[0]['data']['resolution'], what: MessageKey) => {
    setBusy(true);
    try {
      const res = await resolveException({ data: { exceptionId: ex.id, resolution } });
      if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
      toast(t('wk.cleared', { route: ex.route, day: dayShort, what: t(what) }));
      await router.invalidate();
    } finally {
      setBusy(false);
    }
  };

  // "New driver": the whole driver form like everyone else, filled with what the list says (Dec 9 2026).
  const [newDriver, setNewDriver] = useState<{ contractors: { id: string; name: string }[] } | null>(null);
  const openNewDriver = async () => {
    const setup = await getSetup();
    setNewDriver({ contractors: setup.contractors.filter((c) => c.active) });
  };
  const saveNewDriver = async (driver: DriverFormInput) => {
    const res = await resolveException({ data: { exceptionId: ex.id, resolution: { action: 'new_driver', fullName: driver.fullName.trim() || ex.rawName!, driver } } });
    if (!res.ok) return res;
    return { ok: true as const, value: { id: ex.id, name: driver.fullName } };
  };

  let title: string, body: string;
  switch (ex.type) {
    case 'unknown_name':
      title = t('wk.ex.unknown_name', { day }); body = t('wk.ex.unknown_name.body', { pieces: ex.pieces ?? 0, name: ex.rawName ?? '' }); break;
    case 'no_driver':
      title = t('wk.ex.no_driver', { day });
      body = ex.listOff ? t('wk.ex.no_driver.off', { pieces: ex.pieces ?? 0, client: week.operation.name }) : t('wk.ex.no_driver.body', { pieces: ex.pieces ?? 0 });
      break;
    case 'unconfirmed':
      title = t('wk.ex.unconfirmed', { day }); body = t('wk.ex.unconfirmed.body', { pieces: ex.pieces ?? 0, driver: ex.payee ?? '', client: week.operation.name }); break;
    case 'low_pieces': {
      title = ex.pieces === 1 ? t('wk.ex.low_pieces.one', { day }) : t('wk.ex.low_pieces', { day, pieces: ex.pieces ?? 0 });
      const parts = [];
      if (ex.payee) parts.push(t('wk.ex.low_pieces.body', { driver: ex.payee, low: ex.low ?? '–', high: ex.high ?? '–' }));
      if (ex.dayBefore != null && ex.dayAfter != null) parts.push(t('wk.ex.low_pieces.bodyNeighbours', { before: ex.dayBefore, after: ex.dayAfter }));
      body = parts.join(' ');
      break;
    }
    default:
      title = t('wk.ex.no_pieces', { day }); body = t('wk.ex.no_pieces.body', { driver: ex.payee ?? '', client: week.operation.name });
  }
  // Wrong driver code: one person on a code the client didn't report, one reported code with nobody on it.
  const pair = ex.type === 'no_pieces' && !split && ex.moveTo.length === 1 ? ex.moveTo[0]! : null;
  if (pair) {
    title = t('wk.ex.wrongCode', { day });
    body = t('wk.ex.wrongCode.body', { driver: ex.payee ?? '', from: ex.route, to: pair.route, pieces: pair.pieces, client: week.operation.name });
  } else if (ex.type === 'no_pieces' && ex.moveTo.length > 1) {
    body += ` ${t('wk.ex.moveHint', { client: week.operation.name, codes: ex.moveTo.map((m) => m.route).join(', ') })}`;
  }

  const can = week.canResolve;
  return (
    <li className="ex-card">
      {newDriver && (
        <DriverDialog initial={{ fullName: ex.rawName ?? '', worksTforce: true, worksHovership: false }} contractors={newDriver.contractors}
          save={saveNewDriver} onClose={() => setNewDriver(null)}
          onSaved={async (d) => { toast(t('wk.cleared', { route: ex.route, day: dayShort, what: t('wk.resolved.newDriverNamed', { name: d.name }) })); await router.invalidate(); }} />
      )}
      <div className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
        <WarningDiamond size={24} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="row" style={{ gap: 8 }}><RoutePlate code={ex.route} needsDriver={ex.type === 'unknown_name' || ex.type === 'no_driver'} /><strong>{title}</strong></div>
          <p style={{ margin: '6px 0 0', color: 'var(--ink-3)' }}>{body}</p>
        </div>
      </div>
      {notOursForm && (
        <form className="stack ex-actions" onSubmit={(e) => { e.preventDefault(); void resolve({ action: 'not_ours', note: note.trim() || null }, 'wk.resolved.not_ours'); }}>
          <TextField label={t('wk.notOursNote', { client: week.operation.name })} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} hint={t('wk.notOursNoteHint')} />
          <div className="row">
            <Button type="submit" variant="primary" disabled={busy}>{t('wk.notOursSave')}</Button>
            <Button onClick={() => setNotOursForm(false)}>{t('common.cancel')}</Button>
          </div>
        </form>
      )}
      <Link className="ex-daylink" to="/tforce/today" search={(dayOp ? { date: ex.date, op: dayOp } : { date: ex.date }) as never}>{t('wk.openDay', { day: dayShort })}</Link>
      {can && !assigning && !piecesForm && !notOursForm && pair && (
        <div className="row ex-actions">
          <Button variant="primary" disabled={busy} onClick={() => resolve({ action: 'move', toRouteId: pair.routeId }, 'wk.resolved.moved')}>{t('wk.moveTo', { driver: ex.payee ?? '', to: pair.route })}</Button>
          <Button disabled={busy} onClick={async () => {
            onSplit?.();
            setBusy(true);
            try { const res = await notWrongCode({ data: { exceptionId: ex.id } }); if (!res.ok) toast(t(`error.${res.code}` as MessageKey)); await router.invalidate(); } finally { setBusy(false); }
          }}>{t('wk.notSame')}</Button>
        </div>
      )}
      {can && !assigning && !piecesForm && !notOursForm && !pair && (
        <div className="row ex-actions">
          {ex.type === 'unconfirmed' && ex.payeeRef && <>
            <Button variant="primary" disabled={busy} onClick={() => resolve({ action: 'assign', payee: ex.payeeRef!.driverId ? { driverId: ex.payeeRef!.driverId } : { contractorId: ex.payeeRef!.contractorId! } }, 'wk.resolved.confirmed')}>{t('wk.confirmDriver', { driver: ex.payee ?? '' })}</Button>
            <Button disabled={busy} onClick={() => setAssigning(true)}>{t('wk.assignOther')}</Button>
          </>}
          {ex.type === 'no_pieces' && ex.moveTo.length > 1 && ex.moveTo.map((m) => (
            <Button key={m.routeId} disabled={busy} onClick={() => resolve({ action: 'move', toRouteId: m.routeId }, 'wk.resolved.moved')}>{t('wk.moveTo', { driver: ex.payee ?? '', to: m.route })}</Button>
          ))}
          {(ex.type === 'unknown_name' || ex.type === 'no_driver') && <>
            <Button variant="primary" onClick={() => setAssigning(true)}>{t('wk.assign')}</Button>
            {ex.type === 'unknown_name' && ex.rawName && <Button disabled={busy} onClick={openNewDriver}>{t('wk.newDriver', { name: ex.rawName })}</Button>}
            {ex.type === 'unknown_name' && <Button disabled={busy} onClick={() => setNotOursForm(true)}>{t('wk.notOurs')}</Button>}
          </>}
          {ex.type === 'low_pieces' && <Button disabled={busy} onClick={() => resolve({ action: 'pay_as_reported' }, 'wk.resolved.pay_as_reported')}>{t('wk.payAsReported')}</Button>}
          {(ex.type === 'low_pieces' || ex.type === 'no_pieces') && <>
            {week.canPayOther && ex.basis?.hasPayee && <Button disabled={busy} onClick={() => setPiecesForm('pay_other')}>{t('wk.payOther')}</Button>}
            <Button disabled={busy} onClick={() => setPiecesForm('ask_client')}>{t('wk.askClient', { client: week.operation.name })}</Button>
          </>}
          {ex.type === 'no_pieces' && <Button disabled={busy} onClick={() => resolve({ action: 'didnt_run' }, 'wk.resolved.didnt_run')}>{t('wk.didntRun')}</Button>}
        </div>
      )}
      {piecesForm && ex.basis && (
        <PiecesForm mode={piecesForm} client={week.operation.name} showMoney={week.showMoney} ex={ex} basis={ex.basis} canPayOther={week.canPayOther} busy={busy} onCancel={() => setPiecesForm(null)}
          onSubmit={(r) => resolve(r, r.action === 'pay_other' ? 'wk.resolved.pay_other' : 'wk.resolved.ask_client')} />
      )}
      {assigning && (
        <form className="row ex-actions" style={{ alignItems: 'flex-end' }} onSubmit={(e) => {
          e.preventDefault();
          if (!payee) return;
          const p = payee.startsWith('c:') ? { contractorId: payee.slice(2) } : { driverId: payee.slice(2) };
          void resolve({ action: 'assign', payee: p }, 'wk.resolved.assigned_driver');
        }}>
          <div className="field" style={{ flex: '1 1 220px' }}>
            <label htmlFor={`assign-${ex.id}`}>{t('wk.driverFor', { route: ex.route, day: dayShort })}</label>
            <select id={`assign-${ex.id}`} className="input" required value={payee} onChange={(e) => setPayee(e.target.value)}>
              <option value="" />
              <optgroup label={t('td.groupContractors')}>{week.options.contractors.map((c) => <option key={c.id} value={`c:${c.id}`}>{c.name}</option>)}</optgroup>
              <optgroup label={t('td.groupDrivers')}>{week.options.drivers.map((d) => <option key={d.id} value={`d:${d.id}`}>{d.name}</option>)}</optgroup>
            </select>
          </div>
          <Button type="submit" variant="primary" disabled={busy || !payee}>{t('wk.saveAssign')}</Button>
          <Button onClick={() => setAssigning(false)}>{t('common.cancel')}</Button>
        </form>
      )}
    </li>
  );
}

type Resolution = Parameters<typeof resolveException>[0]['data']['resolution'];

/**
 * What the payee is paid for the day, and for "Ask T-Force" what is claimed. Nothing is preset for the
 * payee: the owner decides (a dispatcher can only keep what the client reported).
 */
function PiecesForm({ mode, client, showMoney, ex, basis, canPayOther, busy, onCancel, onSubmit }: {
  mode: 'pay_other' | 'ask_client'; client: string; showMoney: boolean; ex: Ex; basis: NonNullable<Ex['basis']>; canPayOther: boolean; busy: boolean;
  onCancel: () => void; onSubmit: (r: Resolution) => void;
}) {
  const t = useT();
  const f = useFormat();
  const [pay, setPay] = useState<'reported' | 'other' | null>(mode === 'pay_other' ? 'other' : canPayOther && basis.hasPayee ? null : 'reported');
  const [payQty, setPayQty] = useState('');
  const [claimQty, setClaimQty] = useState(String(basis.suggestedQuantity || ''));
  const [amount, setAmount] = useState(basis.clientRateCents != null && basis.suggestedQuantity ? ((basis.suggestedQuantity * basis.clientRateCents) / 100).toFixed(2) : '');
  const [amountTouched, setAmountTouched] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const id = `pf-${ex.id}`;
  const pieces = (n: number) => (n === 1 ? t('wk.pf.onePiece') : t('wk.pf.nPieces', { n }));
  const payQuantity = pay === 'reported' ? basis.reported : Number(payQty);
  const payDiff = pay === 'other' && payQty !== '' && basis.payeeRateCents != null ? (Number(payQty) - basis.reported) * basis.payeeRateCents : null;

  const changeClaimQty = (v: string) => {
    setClaimQty(v);
    if (!amountTouched && basis.clientRateCents != null && /^\d+$/.test(v)) setAmount(((Number(v) * basis.clientRateCents) / 100).toFixed(2));
  };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!pay) return setError(t('wk.pf.choosePay'));
    if (pay === 'other' && !/^\d+$/.test(payQty)) return setError(t('wk.pf.payQtyRequired'));
    if (mode === 'pay_other') return onSubmit({ action: 'pay_other', payQuantity });
    if (!/^\d+$/.test(claimQty) || Number(claimQty) <= 0) return setError(t('wk.pf.claimQtyRequired'));
    let claimCents: number | null = null;
    if (showMoney) {
      try { claimCents = toCents(amount); } catch { return setError(t('error.invalid_amount')); }
      if (claimCents <= 0) return setError(t('error.invalid_amount'));
    }
    onSubmit({ action: 'ask_client', claimQuantity: Number(claimQty), claimCents, payQuantity, note: note.trim() || null });
  };

  return (
    <form className="stack ex-actions pieces-form" onSubmit={submit} aria-labelledby={`${id}-title`}>
      <strong id={`${id}-title`}>{mode === 'pay_other' ? t('wk.payOther') : t('wk.askClient', { client })}</strong>
      <p className="muted" style={{ margin: 0 }}>{t('wk.pf.facts', { client, reported: pieces(basis.reported), usual: basis.usual })}</p>
      {mode === 'ask_client' && <>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <TextField label={t('wk.pf.claimQty')} inputMode="numeric" required value={claimQty} onChange={(e) => changeClaimQty(e.target.value.replace(/\D/g, ''))}
            hint={basis.suggestedQuantity ? t('wk.pf.claimQtyHint', { n: basis.suggestedQuantity }) : undefined} />
          {showMoney && (
            <TextField label={t('wk.pf.claimAmount')} inputMode="decimal" required value={amount} onChange={(e) => { setAmount(e.target.value); setAmountTouched(true); }}
              hint={basis.clientRateCents != null ? t('wk.pf.claimAmountHint', { rate: f.money(basis.clientRateCents) }) : t('wk.pf.claimAmountNoRate')} />
          )}
        </div>
        <TextField label={t('wk.pf.note')} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} hint={t('wk.pf.noteHint')} />
      </>}
      {mode === 'ask_client' && (
        <fieldset className="stack" style={{ gap: 8, border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontWeight: 500, marginBottom: 6 }}>{t('wk.pf.payLegend', { driver: ex.payee ?? '' })}</legend>
          <CheckField type="radio" name={`${id}-pay`} checked={pay === 'reported'} onChange={() => setPay('reported')} label={t('wk.pf.payReported', { n: pieces(basis.reported) })} />
          {canPayOther && basis.hasPayee && <CheckField type="radio" name={`${id}-pay`} checked={pay === 'other'} onChange={() => setPay('other')} label={t('wk.pf.payOtherChoice')} />}
          {!canPayOther && <span className="muted" style={{ fontSize: 13.5 }}>{t('wk.pf.ownerDecides')}</span>}
        </fieldset>
      )}
      {pay === 'other' && (
        <TextField label={t('wk.pf.payQty', { driver: ex.payee ?? '' })} inputMode="numeric" required value={payQty} onChange={(e) => setPayQty(e.target.value.replace(/\D/g, ''))}
          hint={payDiff != null ? t(payDiff >= 0 ? 'wk.pf.payMore' : 'wk.pf.payLess', { amount: f.money(Math.abs(payDiff)) }) : t('wk.pf.payQtyHint')} />
      )}
      {error && <p role="alert" className="field-error" style={{ margin: 0 }}>{error}</p>}
      <div className="row">
        <Button type="submit" variant="primary" disabled={busy}>{t(mode === 'pay_other' ? 'wk.pf.savePay' : 'wk.pf.saveClaim')}</Button>
        <Button onClick={onCancel}>{t('common.cancel')}</Button>
      </div>
    </form>
  );
}

export function ResolvedList({ items }: { items: Ex[] }) {
  const t = useT();
  const f = useFormat();
  if (!items.length) return null;
  return (
    <details className="resolved">
      <summary>{t('wk.resolvedTitle')} ({items.length})</summary>
      <ul>
        {items.map((e) => (
          <li key={e.id}><RoutePlate code={e.route} size="sm" /> {f.date(e.date, { weekday: 'short', month: 'short', day: 'numeric' })}: {e.didntRun ? t('wk.resolved.didnt_run') : e.newDriver ? t('wk.resolved.newDriverNamed', { name: e.newDriver }) : e.resolution ? t(`wk.resolved.${e.resolution}` as MessageKey) : ''}{e.note ? ` · ${e.note}` : ''}</li>
        ))}
      </ul>
    </details>
  );
}

/**
 * Above the cards: the days a driver code was on the list but T-Force reported nothing. Usually it just
 * didn't run, so one tap closes them all ("none of these ran"); one that did run is opened on its own.
 */
export function NoPiecesBulk({ week }: { week: Week }) {
  const t = useT();
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const n = week.exceptions.filter((e) => e.status === 'open' && e.type === 'no_pieces').length;
  if (!week.canResolve || n < 2) return null;
  const go = async () => {
    setBusy(true);
    try {
      const res = await resolveNoPieces({ data: { start: week.week.start, operation: week.operation.code } });
      if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
      toast(t('wk.noPiecesClosed', { count: res.value }));
      await router.invalidate();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="notice notice-info" style={{ margin: '0 16px 12px', flexWrap: 'wrap', gap: 10 }}>
      <span style={{ flex: '1 1 260px' }}>{t('wk.noPiecesLead', { count: n, client: week.operation.name })}</span>
      <Button onClick={go} disabled={busy}>{t('wk.noPiecesAll', { count: n })}</Button>
    </div>
  );
}
