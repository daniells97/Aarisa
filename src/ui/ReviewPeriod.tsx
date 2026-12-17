import { useState } from 'react';
import { useNavigate, useRouteContext } from '@tanstack/react-router';
import { useT } from '~/i18n';
import { addDays, todayLA, weekStart } from '~/domain/dates';
import { presets } from './presets';
import { Button } from './Button';
import { Icon } from './icons';
import { useFormat } from './format';

type Mode = 'week' | 'range';

/**
 * What to review (client request, Dec 9 2026), in one bar: the kind (a week or any dates) and, right
 * next to it, its dates. The same two kinds for every client: no pay-period option (client, Dec 9 2026). One day is a range
 * with the same From and To (client decision). Week opens the weekly check; dates open the review by dates
 * with one column per date. Paying is separate: Payroll pays the approved days of the dates the owner picks.
 */
export function ReviewPeriod({ client, mode, from, to }: { client: string; mode: Mode; from: string; to?: string }) {
  const t = useT();
  const f = useFormat();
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
  const goWeek = (d: string) => navigate({
    to: op.driverSource === 'daily_list' ? '/tforce/week/$weekId' : '/hovership/week/$weekId',
    params: { weekId: weekStart(d) }, search: (opParam ? { op: opParam } : {}) as never,
  });
  const goDates = (a: string, b: string) => navigate({ to: '/reviews/pending', search: { from: a, to: b, client: op.code } as never });
  // The whole range, with the weekday, so it's clear which days are under review.
  const short = (d: string) => f.date(d, { weekday: 'short', month: 'short', day: 'numeric' });

  const step = (label: string, back: boolean, onClick: () => void) => (
    <button type="button" className="step" aria-label={label} onClick={onClick}>
      <Icon name={back ? 'chevronLeft' : 'chevronRight'} width={18} height={18} />
    </button>
  );

  // Quick dates (client request, Dec 17 2026): back to this week in one tap; weeks open the weekly check, the rest
  // open the review by dates.
  const chips = (
    <div className="fx-chips rp-chips" role="group" aria-label={t('fb.period')}>
      {presets(todayLA()).map((p) => {
        const on = p.week ? mode === 'week' && from === p.from : mode === 'range' && from === p.from && to === p.to;
        return <button key={p.key} type="button" className={on ? 'fx-chip on' : 'fx-chip'} aria-pressed={on}
          onClick={() => void (p.week ? goWeek(p.from) : goDates(p.from, p.to))}>{t(p.key)}</button>;
      })}
    </div>
  );

  return (
    <div className="stack rp-wrap" style={{ gap: 8 }}>
    <div className="period-bar">
      <nav className="seg" aria-label={t('rp.label')}>
        <button type="button" aria-pressed={open === 'week'} onClick={() => (mode === 'week' ? setOpen('week') : void goWeek(from))}>{t('rp.week')}</button>
        <button type="button" aria-pressed={open === 'range'} onClick={() => setOpen('range')}>{t('rp.range')}</button>
      </nav>
      {open === 'week' && mode === 'week' && (
        <div className="week-nav">
          {step(t('hs.prevWeek'), true, () => void goWeek(addDays(from, -7)))}
          <span className="num" aria-live="polite">{short(from)} – {short(addDays(from, 6))}</span>
          {step(t('hs.nextWeek'), false, () => void goWeek(addDays(from, 7)))}
        </div>
      )}
      {open === 'range' && (
        <form className="row period-range" onSubmit={(e) => { e.preventDefault(); if (rFrom) void goDates(rFrom, rTo && rTo >= rFrom ? rTo : rFrom); }}>
          <div className="field"><label htmlFor="rp-from">{t('pd.from')}</label><input id="rp-from" type="date" className="input" required value={rFrom} onChange={(e) => setRFrom(e.target.value)} /></div>
          <div className="field"><label htmlFor="rp-to">{t('pd.to')}</label><input id="rp-to" type="date" className="input" value={rTo} min={rFrom || undefined} onChange={(e) => setRTo(e.target.value)} /></div>
          <Button type="submit" variant="primary">{t('pd.applyRange')}</Button>
        </form>
      )}
    </div>
    {chips}
    </div>
  );
}
