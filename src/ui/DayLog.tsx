import { Link, useRouter } from '@tanstack/react-router';
import { useLocale, useT } from '~/i18n';
import type { getExtraJobs } from '~/server/extra-jobs-fns';
import type { getDayNotesLoans } from '~/server/ledger-fns';
import { buttonClass } from './Button';
import { useFormat } from './format';
import { NotesLoansButton } from './NotesLoansButton';
import { Panel } from './Panel';
import { serviceLabel } from './service-label';

export interface DayLogData {
  jobs: Awaited<ReturnType<typeof getExtraJobs>>;
  notes: Awaited<ReturnType<typeof getDayNotesLoans>>;
}

/**
 * Today's drivers, after the list (client request, Nov 30 2026): the extra jobs logged for that day, then the
 * notes and loans of that day. Each says where to add one.
 */
export function DayLog({ date, log, drivers }: { date: string; log: DayLogData; drivers: { id: string; name: string }[] }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const router = useRouter();
  const { jobs } = log.jobs;
  const { notes, loans } = log.notes;
  return (
    <>
      <Panel title={t('dl.extrasTitle')} id="day-extras">
        <div className="panel-body stack" style={{ gap: 12 }}>
          {jobs.length === 0 ? <p className="muted" style={{ margin: 0 }}>{t('dl.noExtras')}</p> : (
            <ul className="day-log">
              {jobs.map((j) => (
                <li key={j.id}>
                  <span><strong>{j.payee}</strong> · {serviceLabel({ name: j.serviceName, nameEs: j.serviceNameEs }, locale)}{j.nearRoute && ` · ${j.nearRoute}`}
                    {j.note && <span className="sub">{j.note}</span>}</span>
                  <span className="num">{f.money(j.driverAmountCents)}</span>
                </li>
              ))}
            </ul>
          )}
          {log.jobs.canLog && (
            <span className="row" style={{ gap: 8 }}>
              <Link to="/extra-jobs/new" search={{ date, from: 'today', op: log.jobs.operation.code }} className={buttonClass('secondary', 'sm')}>{t('td.logExtra')}</Link>
              {jobs.length > 0 && <Link to="/extra-jobs" className={buttonClass('secondary', 'sm')}>{t('dl.seeAll')}</Link>}
            </span>
          )}
        </div>
      </Panel>
      <Panel title={t('dl.notesTitle')} id="day-notes">
        <div className="panel-body stack" style={{ gap: 12 }}>
          {notes.length === 0 && loans.length === 0 ? <p className="muted" style={{ margin: 0 }}>{t('dl.noNotes')}</p> : (
            <ul className="day-log">
              {loans.map((l) => (
                <li key={l.id}>
                  <span><strong>{l.name}</strong> · {t(`df.kind.${l.kind}`)}{l.note && <span className="sub">{l.note}</span>}</span>
                  <span className="num">{f.money(l.amountCents)}</span>
                </li>
              ))}
              {notes.map((n) => (
                <li key={n.id}>
                  <span><strong>{n.name}</strong>: {n.body}{n.by && <span className="sub">{n.by}{n.resolved ? ` · ${t('dl.resolved')}` : ''}</span>}</span>
                </li>
              ))}
            </ul>
          )}
          <span><NotesLoansButton drivers={drivers} onClose={() => void router.invalidate()} /></span>
        </div>
      </Panel>
    </>
  );
}
