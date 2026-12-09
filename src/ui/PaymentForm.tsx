import { useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useT, type MessageKey } from '~/i18n';
import { addDays, weekStart } from '~/domain/dates';
import { newPayment, type getRuns } from '~/server/payroll-fns';
import { Button, CheckField, Dialog, useFormat, useToast } from '~/ui';
import { rangeText } from './payroll-text';

type Ops = Awaited<ReturnType<typeof getRuns>>['operations'];
type Mode = 'week' | 'day' | 'range';

/**
 * A new payment (client decision, Dec 9 2026): pick a week, one day or any dates. It pays only the approved
 * days of those dates that aren't paid yet; approved, unpaid days from before can go in too. Owner only.
 */
export function PaymentForm({ operations, onClose }: { operations: Ops; onClose: () => void }) {
  const t = useT();
  const f = useFormat();
  const toast = useToast();
  const navigate = useNavigate();
  const [code, setCode] = useState(operations.find((o) => !o.openRunId)?.code ?? operations[0]?.code ?? '');
  const op = operations.find((o) => o.code === code);
  // The contract's own cycle decides the dates offered first (rule 8): a week, or its two weeks.
  const [mode, setMode] = useState<Mode>(op?.payCycle === 'weekly' ? 'week' : 'range');
  const [day, setDay] = useState(op?.suggested.from ?? '');
  const [from, setFrom] = useState(op?.suggested.from ?? '');
  const [to, setTo] = useState(op?.suggested.to ?? '');
  const [earlier, setEarlier] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!op) return null;

  const pick = (c: string) => {
    const o = operations.find((x) => x.code === c)!;
    setCode(c);
    setMode(o.payCycle === 'weekly' ? 'week' : 'range');
    setDay(o.suggested.from); setFrom(o.suggested.from); setTo(o.suggested.to);
  };
  const dates = mode === 'week' ? (day ? { start: weekStart(day), end: addDays(weekStart(day), 6) } : null)
    : mode === 'day' ? (day ? { start: day, end: day } : null)
    : from ? { start: from, end: to && to >= from ? to : from } : null;
  // Approved days from before the dates that aren't paid yet (the list knows the first unpaid one).
  const before = !!dates && !!op.unpaid && op.unpaid.first < dates.start;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dates) return;
    setBusy(true);
    try {
      const res = await newPayment({ data: { operation: op.code, from: dates.start, to: dates.end, includesEarlier: before && earlier } });
      if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
      await navigate({ to: '/payroll/$runId', params: { runId: res.value.runId } });
    } finally { setBusy(false); }
  };

  return (
    <Dialog open onClose={onClose} title={t('pm.title')}>
      <form className="stack" onSubmit={submit}>
        <p style={{ margin: 0 }} className="muted">{t('pm.intro')}</p>
        {operations.length > 1 && (
          <div className="field">
            <label htmlFor="pm-op">{t('pd.client')}</label>
            <select id="pm-op" className="input" value={code} onChange={(e) => pick(e.target.value)}>
              {operations.map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
            </select>
          </div>
        )}
        {op.openRunId ? (
          <p className="notice" role="note" style={{ margin: 0 }}>
            {t('pm.openExists')} <Link to="/payroll/$runId" params={{ runId: op.openRunId }}>{t('pm.openIt')}</Link>
          </p>
        ) : (
          <>
            <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
              <legend>{t('pm.what')}</legend>
              <div className="seg" role="group">
                {(['week', 'day', 'range'] as const).map((m) => (
                  <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>{t(`pm.mode.${m}`)}</button>
                ))}
              </div>
            </fieldset>
            {mode === 'range' ? (
              <div className="row" style={{ gap: 12 }}>
                <div className="field"><label htmlFor="pm-from">{t('pd.from')}</label><input id="pm-from" type="date" className="input" required value={from} onChange={(e) => setFrom(e.target.value)} /></div>
                <div className="field"><label htmlFor="pm-to">{t('pd.to')}</label><input id="pm-to" type="date" className="input" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></div>
              </div>
            ) : (
              <div className="field">
                <label htmlFor="pm-day">{t(mode === 'week' ? 'pm.anyDay' : 'pm.day')}</label>
                <input id="pm-day" type="date" className="input" required value={day} onChange={(e) => setDay(e.target.value)} />
              </div>
            )}
            {dates && <p style={{ margin: 0 }}><strong>{t('pm.dates', { range: rangeText(dates, t, f) })}</strong></p>}
            <p className="muted" style={{ margin: 0, fontSize: 14 }}>
              {op.unpaid ? t('pm.unpaid', { count: op.unpaid.count, range: rangeText({ start: op.unpaid.first, end: op.unpaid.last }, t, f) }) : t('pm.noneApproved')}
            </p>
            {before && <CheckField label={t('pm.earlier', { date: f.date(op.unpaid!.first, { month: 'long', day: 'numeric' }) })} checked={earlier} onChange={(e) => setEarlier(e.target.checked)} />}
            <div className="row">
              <Button type="submit" variant="primary" disabled={busy || !dates}>{t('pm.submit')}</Button>
              <Button onClick={onClose}>{t('common.cancel')}</Button>
            </div>
          </>
        )}
      </form>
    </Dialog>
  );
}
