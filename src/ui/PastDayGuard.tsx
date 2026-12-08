import { useRef, useState, type ReactNode } from 'react';
import { addDays, todayLA } from '~/domain/dates';
import { useT } from '~/i18n';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { CheckField } from './Field';
import { useFormat } from './format';

/** Today, yesterday and the day before change freely; from this many days back a change asks first. */
export const PAST_DAY_CONFIRM_AFTER = 3;

export function needsPastDayConfirm(date: string, today = todayLA()) {
  return date <= addDays(today, -PAST_DAY_CONFIRM_AFTER);
}

const CONTROL = 'button, input, select, textarea, [role="combobox"], [role="option"], [role="menuitem"], [contenteditable="true"]';

export type DayPayroll = { crossed: boolean; run: { status: string; start: string; end: string } | null };

/**
 * Wraps a day screen (any client). On a day 3 or more days back, the first touch on anything that changes it
 * asks to confirm; once confirmed the rest of that day goes freely until another day is opened
 * (client request, Dec 8 2026). Links (date arrows, client tabs) and anything marked data-past-ok never ask.
 * A day already in the weekly cross-check or in a payroll run asks once more, with a box to tick, whatever
 * its age: a change there can move the exceptions and what people are paid.
 */
export function PastDayGuard({ date, canEdit, client, payroll, children }: { date: string; canEdit: boolean; client: string; payroll: DayPayroll; children: ReactNode }) {
  const t = useT();
  const f = useFormat();
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const pending = useRef<HTMLElement | null>(null);
  const old = needsPastDayConfirm(date);
  // Approved or paid runs are locked by the server already; these are the ones still open to change.
  const run = payroll.run && !['approved', 'paid'].includes(payroll.run.status) ? payroll.run : null;
  const risky = payroll.crossed || !!run;
  const guarded = canEdit && (old || risky) && confirmedFor !== date;
  const short = (d: string) => f.date(d, { month: 'short', day: 'numeric' });
  const day = f.date(date, { weekday: 'long', month: 'long', day: 'numeric' });
  const daysBack = Math.round((Date.parse(`${todayLA()}T12:00:00Z`) - Date.parse(`${date}T12:00:00Z`)) / 86_400_000);

  const stop = (e: React.SyntheticEvent) => {
    if (!guarded || asking) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>(CONTROL);
    if (!el || el.closest('[data-past-ok]') || el.closest('dialog')) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'focus') el.blur();
    pending.current = el;
    setUnderstood(false);
    setAsking(true);
  };

  const confirm = () => {
    setConfirmedFor(date);
    setAsking(false);
    const el = pending.current;
    pending.current = null;
    // Carry on with what was touched: a field gets the cursor, a button its tap.
    setTimeout(() => {
      if (!el || !el.isConnected) return;
      if (el.matches('input, textarea, select, [role="combobox"]')) el.focus();
      else el.click();
    }, 0);
  };

  return (
    <div onPointerDownCapture={stop} onMouseDownCapture={stop} onClickCapture={stop} onFocusCapture={stop} onKeyDownCapture={stop} style={{ display: 'contents' }}>
      {canEdit && (old || risky) && (
        <p className={risky ? 'notice' : 'notice notice-info'} style={{ margin: 0 }} data-past-ok>
          {confirmedFor === date ? t('past.editing', { day })
            : risky ? t('past.noticeRisky', { day, client })
            : t('past.notice', { day, days: daysBack })}
        </p>
      )}
      {children}
      {asking && (
        <Dialog open onClose={() => { setAsking(false); pending.current = null; }} title={t(risky ? 'past.titleRisky' : 'past.title', { day })}>
          <div className="stack" data-past-ok>
            {old && <p style={{ margin: 0 }}>{t('past.body', { days: daysBack })}</p>}
            {risky && (
              <div className="notice" role="note">
                <strong>{t('past.riskyTitle')}</strong>
                <ul style={{ margin: '6px 0 0', paddingLeft: 20 }}>
                  {payroll.crossed && <li>{t('past.crossed', { client })}</li>}
                  {run && <li>{t('past.inRun', { start: short(run.start), end: short(run.end) })}</li>}
                </ul>
              </div>
            )}
            {risky && <CheckField label={t('past.understand')} checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />}
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <Button onClick={() => { setAsking(false); pending.current = null; }}>{t('common.cancel')}</Button>
              <Button variant="primary" disabled={risky && !understood} onClick={confirm}>{t('past.yes')}</Button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
