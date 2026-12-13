import { useEffect, useId, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useLocale, useT, type MessageKey } from '~/i18n';
import { claimCorrectedReportPieces, correctReportRecord, getReportRecord, removeReportRecord, restoreReportRecord, undoReportCorrection } from '~/server/report-corrections-fns';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { Panel } from './Panel';
import { serviceLabel } from './service-label';
import { useFormat } from './format';
import { useToast } from './Toast';

type Ref = { operation: string; date: string; route?: string; driverId?: string };
type Rec = Awaited<ReturnType<typeof getReportRecord>>;
type Outcome = { ok: true } | { ok: false; code: string };

/**
 * One record of a loaded report, corrected by the owner (client request, Dec 9 2026): change its pieces, set it
 * back to the report's number, remove it or restore it. Every change shows who made it, when and why.
 */
export function ReportRecord({ refTo, onChanged }: { refTo: Ref; onChanged?: () => void }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const toast = useToast();
  const router = useRouter();
  const noteId = useId();
  const [rec, setRec] = useState<Rec | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [tick, setTick] = useState(0);
  const [noteError, setNoteError] = useState(false);
  const { operation, date, route, driverId } = refTo;

  useEffect(() => {
    let live = true;
    void getReportRecord({ data: { operation, date, route, driverId } }).then((r) => {
      if (!live) return;
      setRec(r);
      setValues(Object.fromEntries(r.lines.map((l) => [l.id, String(l.pieces)])));
    });
    return () => { live = false; };
  }, [operation, date, route, driverId, tick]);

  if (!rec) return <p className="muted" style={{ margin: 0 }}>{t('rr.loading')}</p>;
  if (!rec.executionId || rec.lines.length === 0) return <p className="muted" style={{ margin: 0 }}>{t('rr.none')}</p>;
  const executionId = rec.executionId;

  const act = async (call: () => Promise<Outcome>, ok: MessageKey) => {
    setBusy(true);
    try {
      const res = await call();
      if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
      toast(t(ok));
      setNote(''); setConfirmRemove(false); setNoteError(false);
      setTick((x) => x + 1);
      onChanged?.();
      await router.invalidate();
    } finally { setBusy(false); }
  };
  const needNote = () => { if (note.trim()) return false; setNoteError(true); document.getElementById(noteId)?.focus(); return true; };
  const when = (iso: string) => f.dateTime(iso);
  const label = (l: Rec['lines'][number]) => [serviceLabel({ name: l.service, nameEs: l.serviceEs }, locale), l.tier].filter(Boolean).join(' · ');
  const changed = rec.lines.filter((l) => values[l.id] !== String(l.pieces));
  const valid = rec.lines.every((l) => /^\d{1,6}$/.test(values[l.id] ?? ''));

  return (
    <div className="stack report-record" style={{ gap: 12 }}>
      {rec.removed && (
        <p className="notice" role="note" style={{ margin: 0 }}>
          <span>{t('rr.removedBy', { who: rec.removed.by, when: when(rec.removed.at) })} · {t('rr.reason', { note: rec.removed.note })}</span>
        </p>
      )}
      {!rec.removed && rec.corrected && (
        <p className="notice notice-info" role="note" style={{ margin: 0 }}>
          <span>{t('rr.correctedBy', { who: rec.corrected.by, when: when(rec.corrected.at) })} · {t('rr.reason', { note: rec.corrected.note })}</span>
        </p>
      )}

      {!rec.removed && rec.claim && (
        rec.claim.claimed
          ? <p className="muted" style={{ margin: 0 }}>{t('rr.claimDone')}</p>
          : (
            <div className="notice notice-info stack" role="note" style={{ margin: 0, gap: 8, alignItems: 'flex-start' }}>
              <span>{t('rr.claimAsk', { reported: f.number(rec.claim.reported), counted: f.number(rec.claim.reported + rec.claim.quantity), n: f.number(rec.claim.quantity), amount: f.money(rec.claim.cents) })}</span>
              <Button variant="primary" disabled={busy} onClick={() => void act(async () => {
                const res = await claimCorrectedReportPieces({ data: { executionId } });
                return res.ok ? { ok: true } : res;
              }, 'rr.claimed')}>{t('rr.claimButton', { n: f.number(rec.claim.quantity) })}</Button>
            </div>
          )
      )}

      {!rec.removed && (
        <div className="stack" style={{ gap: 8 }}>
          {rec.lines.map((l) => (
            <div key={l.id} className="rr-line">
              <label htmlFor={`rr-${l.id}`}>{label(l)}</label>
              {rec.canEdit
                ? <input id={`rr-${l.id}`} className="input num" inputMode="numeric" pattern="[0-9]*" value={values[l.id] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [l.id]: e.target.value.replace(/\D/g, '') }))} />
                : <strong id={`rr-${l.id}`} className="num">{f.number(l.pieces)}</strong>}
              {l.pieces !== l.reportPieces && <span className="muted rr-report">{t('rr.reportSaid', { n: f.number(l.reportPieces) })}</span>}
            </div>
          ))}
        </div>
      )}

      {rec.lock && <p className="muted" style={{ margin: 0 }}>{t(rec.lock === 'paid' ? 'rr.lockedPaid' : 'rr.lockedApproved')}</p>}

      {rec.canEdit && rec.removed && (
        <div className="row" style={{ gap: 8 }}>
          <Button variant="primary" disabled={busy} onClick={() => void act(() => restoreReportRecord({ data: { executionId } }), 'rr.restored')}>{t('rr.restore')}</Button>
        </div>
      )}

      {rec.canEdit && !rec.removed && (
        <>
          <div className="field">
            <label htmlFor={noteId}>{t('rr.why')}</label>
            <input id={noteId} className="input" maxLength={500} value={note} placeholder={t('rr.whyHint')} aria-invalid={noteError || undefined}
              aria-describedby={noteError ? `${noteId}-err` : undefined} onChange={(e) => { setNote(e.target.value); setNoteError(false); }} />
            {noteError && <span id={`${noteId}-err`} className="field-error">{t('rr.whyNeeded')}</span>}
          </div>
          {confirmRemove ? (
            <div className="stack" style={{ gap: 8 }}>
              <p style={{ margin: 0 }}><strong>{t('rr.removeConfirm')}</strong></p>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <Button variant="danger" disabled={busy} onClick={() => void act(() => removeReportRecord({ data: { executionId, note } }), 'rr.removed')}>{t('rr.removeYes')}</Button>
                <Button disabled={busy} onClick={() => setConfirmRemove(false)}>{t('rr.keep')}</Button>
              </div>
            </div>
          ) : (
            <div className="row rr-actions" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Button variant="primary" disabled={busy || !changed.length || !valid}
                onClick={() => { if (!needNote()) void act(() => correctReportRecord({ data: { executionId, note, lines: rec.lines.map((l) => ({ id: l.id, pieces: Number(values[l.id]) })) } }), 'rr.saved'); }}>
                {t('rr.save')}
              </Button>
              {rec.corrected && <Button disabled={busy} onClick={() => void act(() => undoReportCorrection({ data: { executionId } }), 'rr.undone')}>{t('rr.undo')}</Button>}
              <Button variant="danger" disabled={busy} onClick={() => { if (!needNote()) setConfirmRemove(true); }}>{t('rr.remove')}</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Small mark next to a number the owner changed by hand. */
export function EditMark({ kind }: { kind: 'corrected' | 'removed' | null | undefined }) {
  const t = useT();
  if (!kind) return null;
  return <span className={`edit-mark ${kind}`} title={t(kind === 'removed' ? 'rr.markRemoved' : 'rr.markCorrected')}>
    <span aria-hidden="true">{kind === 'removed' ? '✕' : '✎'}</span><span className="visually-hidden">{t(kind === 'removed' ? 'rr.markRemoved' : 'rr.markCorrected')}</span>
  </span>;
}

export type Edit = { executionId: string; date: string; route: string | null; driverId: string | null; payee: string | null; kind: 'corrected' | 'removed'; reportPieces: number; pieces: number; by: string; at: string; note: string };

/** "Changed by hand": every record of the week the owner corrected or removed, with who, when and why. */
export function RecordEdits({ operation, edits }: { operation: string; edits: Edit[] }) {
  const t = useT();
  const f = useFormat();
  const [open, setOpen] = useState<Edit | null>(null);
  if (!edits.length) return null;
  const name = (e: Edit) => [e.route, e.payee].filter(Boolean).join(' · ');
  return (
    <Panel title={t('rr.editsTitle')} aside={<span className="muted">{edits.length === 1 ? t('rr.editsCountOne') : t('rr.editsCount', { count: edits.length })}</span>}>
      <ul className="rr-edits">
        {edits.map((e) => (
          <li key={e.executionId}>
            <div className="stack" style={{ gap: 2 }}>
              <strong>{name(e)} · {f.date(e.date, { weekday: 'short', month: 'short', day: 'numeric' })}</strong>
              <span>{e.kind === 'removed'
                ? t('rr.lineRemoved', { n: f.number(e.reportPieces) })
                : t('rr.lineCorrected', { from: f.number(e.reportPieces), to: f.number(e.pieces) })}</span>
              <span className="muted" style={{ fontSize: 13.5 }}>{t('rr.lineBy', { who: e.by, when: f.dateTime(e.at) })} · {t('rr.reason', { note: e.note })}</span>
            </div>
            <Button size="sm" onClick={() => setOpen(e)}>{t('rr.open')}</Button>
          </li>
        ))}
      </ul>
      {open && (
        <Dialog open onClose={() => setOpen(null)} title={t('rr.dialogTitle', { what: name(open), day: f.date(open.date, { weekday: 'long', month: 'long', day: 'numeric' }) })}>
          <ReportRecord refTo={{ operation, date: open.date, route: open.route ?? undefined, driverId: open.route ? undefined : open.driverId ?? undefined }} />
        </Dialog>
      )}
    </Panel>
  );
}

/**
 * Hand correction inside a cell's window. Next to an exception it stays closed behind a link, so solving the
 * exception never looks like it needs a reason (client report, Dec 9 2026); on a plain cell it is open.
 */
export function CorrectionSection({ refTo, behindLink }: { refTo: Ref; behindLink: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(!behindLink);
  if (!open) return <button type="button" className="linklike rr-open" onClick={() => setOpen(true)}>{t('rr.openForm')}</button>;
  return (
    <section className="stack" style={{ gap: 10 }} aria-label={t('rr.section')}>
      {behindLink && <h3 className="rr-head">{t('rr.section')}</h3>}
      <ReportRecord refTo={refTo} />
    </section>
  );
}
