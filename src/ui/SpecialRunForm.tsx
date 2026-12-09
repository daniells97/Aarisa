import { useEffect, useState } from 'react';
import { useNavigate, useRouteContext } from '@tanstack/react-router';
import { useT, type MessageKey } from '~/i18n';
import { createSpecial, getSpecialPeople } from '~/server/payroll-fns';
import { Button, Dialog, TextField, useToast } from '~/ui';

/**
 * A special run (client request, Dec 9 2026): pay any dates instead of the contract's cycle, for everyone
 * or for one person. The days leave the regular runs, so nothing is paid twice. Owner only.
 */
export function SpecialRunForm({ onClose }: { onClose: () => void }) {
  const t = useT();
  const toast = useToast();
  const navigate = useNavigate();
  const { session } = useRouteContext({ from: '/_app' });
  const [operation, setOperation] = useState(session.operations[0]?.code ?? '');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [who, setWho] = useState<'all' | 'one'>('all');
  const [driverId, setDriverId] = useState('');
  const [reason, setReason] = useState('');
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (who === 'one' && !people.length) void getSpecialPeople().then(setPeople);
  }, [who, people.length]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await createSpecial({ data: { operation, from, to: to || from, driverId: who === 'one' ? driverId || null : null, reason } });
      if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
      await navigate({ to: '/payroll/$runId', params: { runId: res.value.runId } });
    } finally { setBusy(false); }
  };

  return (
    <Dialog open onClose={onClose} title={t('pay.special.create')}>
      <form className="stack" onSubmit={submit}>
        <p style={{ margin: 0 }} className="muted">{t('pay.special.intro')}</p>
        <div className="field">
          <label htmlFor="sp-op">{t('pd.client')}</label>
          <select id="sp-op" className="input" value={operation} onChange={(e) => setOperation(e.target.value)}>
            {session.operations.map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
          </select>
        </div>
        <div className="row" style={{ gap: 12 }}>
          <div className="field"><label htmlFor="sp-from">{t('pd.from')}</label><input id="sp-from" type="date" className="input" required value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="field"><label htmlFor="sp-to">{t('pd.to')}</label><input id="sp-to" type="date" className="input" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></div>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>{t('pay.special.oneDayHint')}</p>
        <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend>{t('pay.special.who')}</legend>
          <label className="row" style={{ gap: 8, minHeight: 44 }}><input type="radio" name="sp-who" checked={who === 'all'} onChange={() => setWho('all')} />{t('pay.special.everyone')}</label>
          <label className="row" style={{ gap: 8, minHeight: 44 }}><input type="radio" name="sp-who" checked={who === 'one'} onChange={() => setWho('one')} />{t('pay.special.onePerson')}</label>
        </fieldset>
        {who === 'one' && (
          <div className="field">
            <label htmlFor="sp-person">{t('pay.special.person')}</label>
            <select id="sp-person" className="input" required value={driverId} onChange={(e) => setDriverId(e.target.value)}>
              <option value="">—</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        )}
        <TextField label={t('pay.special.reason')} value={reason} required minLength={3} maxLength={300} onChange={(e) => setReason(e.target.value)} hint={t('pay.special.reasonHint')} />
        <div className="row">
          <Button type="submit" variant="primary" disabled={busy}>{t('pay.special.submit')}</Button>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
