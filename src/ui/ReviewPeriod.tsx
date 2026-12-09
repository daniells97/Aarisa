import { useState } from 'react';
import { useNavigate, useRouteContext } from '@tanstack/react-router';
import { useT } from '~/i18n';
import { weekStart } from '~/domain/dates';
import { periodFor } from '~/domain/periods';
import { Button } from './Button';

type Mode = 'week' | 'range' | 'period';

/**
 * What to review (client request, Dec 9 2026): a week, any range of dates (one day = same From and To), or the client's pay
 * period. Week opens the weekly check; the others open the review by dates with one column per date.
 * Approving payroll is separate (Payroll, where a special payment can cover any dates).
 */
export function ReviewPeriod({ client, mode, from, to }: { client: string; mode: Mode; from: string; to?: string }) {
  const t = useT();
  const navigate = useNavigate();
  const { session } = useRouteContext({ from: '/_app' });
  const ops = session.operations;
  const op = ops.find((o) => o.code === client) ?? ops[0];
  const [open, setOpen] = useState<Mode>(mode);
  const [rFrom, setRFrom] = useState(mode === 'range' ? from : '');
  const [rTo, setRTo] = useState(mode === 'range' ? to ?? '' : '');
  if (!op) return null;
  // The first client of each kind keeps the plain address; others add ?op=<code> (as in the menu).
  const first = ops.find((o) => o.driverSource === op.driverSource)?.code;
  const opParam = op.code === first ? undefined : op.code;
  const goWeek = () => navigate({
    to: op.driverSource === 'daily_list' ? '/tforce/week/$weekId' : '/hovership/week/$weekId',
    params: { weekId: weekStart(from) }, search: (opParam ? { op: opParam } : {}) as never,
  });
  const goDates = (f: string, tt: string) => navigate({ to: '/reviews/pending', search: { from: f, to: tt, client: op.code } as never });
  const period = periodFor(op.cycleAnchor, op.payCycle, from);

  return (
    <div className="review-period stack" style={{ gap: 10 }}>
      <nav className="seg" aria-label={t('rp.label')}>
        <button type="button" aria-pressed={mode === 'week'} onClick={() => void goWeek()}>{t('rp.week')}</button>
        <button type="button" aria-pressed={open === 'range'} onClick={() => setOpen('range')}>{t('rp.range')}</button>
        {op.payCycle !== 'weekly' && <button type="button" aria-pressed={mode === 'period'} onClick={() => void goDates(period.start, period.end)}>{t('rp.period')}</button>}
      </nav>
      {open === 'range' && (
        <form className="row" style={{ alignItems: 'flex-end', gap: 12 }} onSubmit={(e) => { e.preventDefault(); if (rFrom) void goDates(rFrom, rTo || rFrom); }}>
          <div className="field"><label htmlFor="rp-from">{t('pd.from')}</label><input id="rp-from" type="date" className="input" required value={rFrom} onChange={(e) => setRFrom(e.target.value)} /></div>
          <div className="field"><label htmlFor="rp-to">{t('pd.to')}</label><input id="rp-to" type="date" className="input" value={rTo} min={rFrom || undefined} onChange={(e) => setRTo(e.target.value)} /></div>
          <Button type="submit" variant="primary">{t('pd.applyRange')}</Button>
          <span className="muted" style={{ fontSize: 13.5, paddingBottom: 10 }}>{t('rp.oneDayHint')}</span>
        </form>
      )}
    </div>
  );
}
