import { useT } from '~/i18n';
import type { RepeatPreview } from '~/server/imports';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { RoutePlate } from './RoutePlate';
import { useFormat } from './format';

/** "3:11 p.m." already ends with a period; "3:11 PM" gets one. */
const endWithPeriod = (x: string) => (x.endsWith('.') ? x : `${x}.`);

/**
 * A file with days already loaded (client request, Dec 9 2026). Nothing is saved yet: it says who loaded those
 * days and when, what's different, the hand changes that would be lost and the approved days kept, then the
 * person updates those days with this file, loads only the days that are new, or cancels.
 */
export function RepeatDialog({ preview, client, byRoute, onChoose, onClose }: {
  preview: RepeatPreview; client: string; byRoute: boolean;
  onChoose: (repeat: 'replace' | 'new_only') => void; onClose: () => void;
}) {
  const t = useT();
  const f = useFormat();
  const day = (d: string) => f.date(d, { weekday: 'short', month: 'short', day: 'numeric' });
  const list = (ds: string[]) => ds.map(day).join(', ');
  const p = preview;
  const replaceable = p.dates.filter((d) => !p.lockedDates.includes(d));
  const last = p.previous[0];
  const nothingDiffers = p.counts.changed + p.counts.added + p.counts.gone === 0;
  return (
    <Dialog open onClose={onClose} wide title={p.identical ? t('rep.titleSame') : t('rep.title')}
      footer={<>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        {p.newDates.length > 0 && <Button onClick={() => onChoose('new_only')}>{t('rep.newOnly', { count: p.newDates.length })}</Button>}
        {!p.identical && !nothingDiffers && p.canReplace && replaceable.length > 0 && <Button variant="primary" onClick={() => onChoose('replace')}>{t('rep.replace')}</Button>}
      </>}>
      <div className="stack rep-body">
        <p style={{ margin: 0 }}>
          {t('rep.loaded', { dates: list(p.dates), client })}
          {last && <> {endWithPeriod(last.by ? t('rep.lastBy', { file: last.fileName ?? '–', who: last.by, when: f.dateTime(last.at) }) : t('rep.last', { file: last.fileName ?? '–', when: f.dateTime(last.at) }))}</>}
        </p>
        {p.newDates.length > 0 && <p style={{ margin: 0 }}>{t('rep.newDates', { dates: list(p.newDates) })}</p>}

        {nothingDiffers
          ? <p className="notice notice-info" style={{ margin: 0 }}>{t('rep.noDiff')}</p>
          : (
            <>
              <p style={{ margin: 0 }}><strong>{t('rep.diffSummary', { changed: p.counts.changed, added: p.counts.added, gone: p.counts.gone, same: p.counts.same })}</strong></p>
              <div className="table-wrap rep-table">
                <table>
                  <caption className="visually-hidden">{t('rep.diffCaption')}</caption>
                  <thead><tr><th scope="col">{t('hi.date')}</th><th scope="col">{byRoute ? t('td.route') : t('rep.driver')}</th><th scope="col" className="r">{t('rep.before')}</th><th scope="col" className="r">{t('rep.after')}</th></tr></thead>
                  <tbody>
                    {p.changes.map((c) => (
                      <tr key={`${c.date}-${c.code}`}>
                        <td className="num" style={{ whiteSpace: 'nowrap' }}>{f.date(c.date, { weekday: 'short', day: 'numeric' })}</td>
                        <td>{byRoute ? <RoutePlate code={c.code} size="sm" /> : <><span className="num">{c.code}</span>{c.name && <span className="sub">{c.name}</span>}</>}</td>
                        <td className="r num">{c.before == null ? <span className="muted">{t('rep.wasntThere')}</span> : f.number(c.before)}</td>
                        <td className="r num">{c.after == null ? <span className="muted">{t('rep.notInFile')}</span> : <strong>{f.number(c.after)}</strong>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

        {!nothingDiffers && p.counts.gone > 0 && p.canReplace && <p className="notice" style={{ margin: 0 }}>{p.counts.gone === 1 ? t('rep.goneWarnOne') : t('rep.goneWarn', { count: p.counts.gone })}</p>}
        {p.handEdits.length > 0 && (
          <p className="notice" style={{ margin: 0 }}>
            {t(p.handEdits.length === 1 ? 'rep.handEditsOne' : 'rep.handEdits', { count: p.handEdits.length, list: p.handEdits.map((e) => `${e.route ?? e.payee ?? ''} ${day(e.date)}${e.by ? ` (${e.by})` : ''}`).join(', ') })}
          </p>
        )}
        {p.lockedDates.length > 0 && <p className="notice notice-info" style={{ margin: 0 }}>{t('rep.locked', { dates: list(p.lockedDates) })}</p>}
        {!p.canReplace && !p.identical && !nothingDiffers && <p className="muted" style={{ margin: 0 }}>{t('rep.ownerOnly')}</p>}
        {!p.identical && !nothingDiffers && p.canReplace && replaceable.length > 0 && <p className="muted" style={{ margin: 0 }}>{t('rep.replaceHint')}</p>}
      </div>
    </Dialog>
  );
}
