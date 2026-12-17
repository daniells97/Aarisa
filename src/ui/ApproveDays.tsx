import { useEffect, useId, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useT, type MessageKey } from '~/i18n';
import { approveDayRange, getDayApproval, unapproveDayRange } from '~/server/tforce-fns';
import { Button, buttonClass } from './Button';
import { WarningDiamond } from './WarningDiamond';
import { Dialog } from './Dialog';
import { useFormat } from './format';
import { useToast } from './Toast';

type State = Awaited<ReturnType<typeof getDayApproval>>;

/**
 * Approve the records of the dates on screen (client request, Dec 9 2026): one day, a week, Dec 1–10…
 * Approved days are locked and only they are paid. Owner only; the owner can take it back until it's paid.
 * It sits in the page header, next to "Upload a report", as buttons with a short status (Dec 9 2026).
 */
export function ApproveDays({ operation, from, to, version, initial }: { operation: string; from: string; to: string; version?: unknown; initial?: State }) {
  const t = useT();
  const f = useFormat();
  const toast = useToast();
  const router = useRouter();
  const [state, setState] = useState<State | null>(initial ?? null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [tip, setTip] = useState(false);
  // People without a driver code aren't paid those days: the button asks before approving (Dec 9 2026).
  const [ask, setAsk] = useState(false);
  const tipId = useId();
  useEffect(() => {
    let live = true;
    void getDayApproval({ data: { operation, from, to } }).then((r) => { if (live) setState(r); });
    return () => { live = false; };
  }, [operation, from, to, version, tick]);
  if (!state) return null;

  const short = (d: string) => f.date(d, { day: 'numeric', month: 'short' });
  const what = from === to ? t('ad.theDay', { day: short(from) }) : t('ad.theRange', { start: short(from), end: short(to) });
  const all = state.pending.length === 0;
  const reason = state.blockers.openExceptions
    ? t(state.blockers.openExceptions === 1 ? 'ad.blockOpenOne' : 'ad.blockOpen', { count: state.blockers.openExceptions })
    : state.blockers.missingReport.length
      ? t('ad.blockReport', { days: state.blockers.missingReport.slice(0, 4).map(short).join(', ') + (state.blockers.missingReport.length > 4 ? '…' : '') })
      : !state.owner ? t('pay.ownerOnly') : undefined;

  const act = async (fn: (a: { data: { operation: string; from: string; to: string } }) => Promise<{ ok: true } | { ok: false; code: string }>, ok: MessageKey) => {
    setBusy(true);
    try {
      const res = await fn({ data: { operation, from, to } });
      if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
      toast(t(ok));
      setTick((x) => x + 1);
      await router.invalidate();
    } finally { setBusy(false); }
  };

  return (
    <div className="approve-days" role="group" aria-label={t('ad.label')}>
      {all && (
        <span className="ad-status ok" title={state.approvedBy && state.approvedAt ? t('ad.by', { who: state.approvedBy, when: f.dateTime(state.approvedAt) }) : undefined}>
          ✓ {t('ad.allApproved', { what })}
        </span>
      )}
      {!all && state.approved.length > 0 && <span className="ad-status muted">{t('ad.some', { n: state.approved.length, total: state.days })}</span>}
      {!all && (() => {
        // Why it can't be approved yet shows as a note only on hover, focus or a tap: it takes no room (Dec 9 2026).
        const blocked = !state.canApprove;
        return (
          <span className="ad-approve" onMouseLeave={() => setTip(false)}>
            <button type="button" className={buttonClass('primary')} aria-disabled={blocked || busy}
              aria-describedby={blocked && reason ? tipId : undefined} onBlur={() => setTip(false)}
              onClick={() => (blocked ? setTip((v) => !v) : busy ? undefined : state.noCode.length ? setAsk(true) : void act(approveDayRange, 'ad.done'))}>
              {from === to ? t('ad.approveDay', { day: short(from) }) : t('ad.approveRange', { start: short(from), end: short(to) })}
            </button>
            {blocked && reason && <span role="tooltip" id={tipId} className={tip ? 'ad-tip open' : 'ad-tip'}><WarningDiamond size={16} />{reason}</span>}
          </span>
        );
      })()}
      {state.canUndo && <Button disabled={busy} onClick={() => act(unapproveDayRange, 'ad.undone')}>{t('ad.undo')}</Button>}
      {ask && (
        <Dialog open onClose={() => setAsk(false)} title={t('ad.noCodeTitle')}
          footer={<>
            <Button onClick={() => setAsk(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" disabled={busy} onClick={() => { setAsk(false); void act(approveDayRange, 'ad.done'); }}>{t('ad.approveAnyway')}</Button>
          </>}>
          <p style={{ marginTop: 0 }}>{t(state.noCode.length === 1 ? 'ad.noCodeBodyOne' : 'ad.noCodeBody', { count: state.noCode.length })}</p>
          <ul style={{ margin: 0 }}>{state.noCode.map((p) => <li key={p.executionId}>{p.name} ({f.date(p.date, { weekday: 'short', day: 'numeric' })})</li>)}</ul>
          <p className="muted" style={{ marginBottom: 0 }}>{t('ad.noCodeHint')}</p>
        </Dialog>
      )}
      {state.paid.length > 0 && <span className="ad-status muted">{t('ad.paidLocked')}</span>}
    </div>
  );
}
