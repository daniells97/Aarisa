import { useEffect, useId, useRef, useState } from 'react';
import { z } from 'zod';
import { Link, createFileRoute, notFound, useRouter, redirect } from '@tanstack/react-router';
import { useT, type MessageKey } from '~/i18n';
import { addDays, weekStart } from '~/domain/dates';
import { getDayApproval, getReviewSummary, getTforceWeek, uploadTforceReport } from '~/server/tforce-fns';
import { giveCode } from '~/server/daily-fns';
import type { ImportOutcome } from '~/server/imports';
import { Button, Figures, Icon, ImportNotice, PageHead, Panel, ReadingSteps, RoutePlate, WarningDiamond, buttonClass, useFormat, useToast } from '~/ui';
import { Dialog } from '~/ui/Dialog';
import { ReviewTabs } from '~/ui/ReviewTabs';
import { ReviewPeriod } from '~/ui/ReviewPeriod';
import { CorrectionSection, EditMark, RecordEdits } from '~/ui/ReportRecord';
import { ApproveDays } from '~/ui/ApproveDays';
import { RepeatDialog } from '~/ui/RepeatDialog';
import type { RepeatPreview } from '~/server/imports';
import { REPORT_ACCEPT, readReportFile } from '~/ui/reportFile';
import { ExceptionList, ResolvedList, NoPiecesBulk } from '~/ui/TforceExceptions';

type Week = Awaited<ReturnType<typeof getTforceWeek>>;

export const Route = createFileRoute('/_app/tforce/week/$weekId')({
  beforeLoad: ({ params, search }) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.weekId) || Number.isNaN(Date.parse(params.weekId))) throw notFound();
    // Any day goes to its week (Sunday to Saturday since AAR-004): old links that start on a Monday still work.
    if (weekStart(params.weekId) !== params.weekId) throw redirect({ to: '/tforce/week/$weekId', params: { weekId: weekStart(params.weekId) }, search, replace: true });
  },
  validateSearch: z.object({ op: z.string().regex(/^[a-z0-9_]{1,40}$/).optional() }),
  loaderDeps: ({ search }) => ({ op: search.op }),
  // The client tabs load with the page, so a reload doesn't show the page first and push it down after (Dec 9 2026).
  loader: async ({ params, deps }) => {
    const [week, reviewTabs] = await Promise.all([getTforceWeek({ data: { start: params.weekId, operation: deps.op } }), getReviewSummary({ data: { start: params.weekId } })]);
    const approval = await getDayApproval({ data: { operation: week.operation.code, from: params.weekId, to: addDays(params.weekId, 6) } });
    return { ...week, reviewTabs, approval };
  },
  component: WeeklyCheck,
});

function WeeklyCheck() {
  const t = useT();
  const f = useFormat();
  const week = Route.useLoaderData();
  const router = useRouter();
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [pending, setPending] = useState<{ fileName: string; text: string; xlsx?: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastDay = week.days.at(-1)!;
  const range = `${f.date(week.week.start, { month: 'long', day: 'numeric' })} – ${f.date(lastDay, { month: 'long', day: 'numeric' })}`;
  const hasReport = week.summary.routeDays > 0;
  const open = week.exceptions.filter((e) => e.status === 'open');
  // Review one day of the week (client request, Dec 9 2026); approving stays per week.
  const [day, setDay] = useState<string | null>(null);
  const shownOpen = day ? open.filter((e) => e.date === day) : open;

  const [repeat, setRepeat] = useState<{ preview: RepeatPreview; file: { fileName: string; text: string; xlsx?: boolean }; columnOverride?: Record<string, string> } | null>(null);
  const send = async (file: { fileName: string; text: string; xlsx?: boolean }, columnOverride?: Record<string, string>, again?: 'replace' | 'new_only') => {
    setError(null); setOutcome(null); setReading(file.fileName);
    try {
      const res = await uploadTforceReport({ data: { ...file, columnOverride, operation: week.operation.code, repeat: again } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      // Days already loaded: nothing saved yet; the window asks what to do.
      if (res.value.status === 'repeated') return setRepeat({ preview: res.value, file, columnOverride });
      if ((res.value.status === 'done' || res.value.status === 'partial') && res.value.replaced?.dates.length) toast(t('rep.replaced', { count: res.value.replaced.dates.length }));
      setOutcome(res.value);
      setPending(res.value.status === 'layout_changed' ? file : null);
      if (res.value.status === 'done' || res.value.status === 'partial') {
        toast(t('wk.imported', { rows: res.value.rows, pieces: f.number(res.value.pieces) }));
        if (res.value.clientAmountCents != null) toast(t('imp.clientAmount', { amount: f.money(res.value.clientAmountCents) }));
        if (res.value.newRoutes.length) toast(t('wk.newRoutes', { routes: res.value.newRoutes.join(', ') }));
      }
      await router.invalidate();
    } catch {
      setError(t('error.generic'));
    } finally {
      setReading(null);
    }
  };
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 5_000_000) return setError(t('error.file_too_big'));
    const read = await readReportFile(file);
    if (!read) return setError(t('error.not_csv'));
    await send(read);
  };
  const upload = (label: MessageKey = 'wk.upload', primary = false) => week.canImport && (
    <Button variant={primary ? 'primary' : 'secondary'} onClick={() => fileInput.current?.click()} disabled={reading != null}>
      <Icon name="upload" width={18} height={18} />{t(label)}
    </Button>
  );

  const approveReason = open.length ? (week.summary.open === 1 ? t('wk.clearFirstOne') : t('wk.clearFirst', { count: week.summary.open })) : undefined;
  return (
    <>
      <PageHead stacked title={t('nav.reviews')} lead={hasReport ? t('wk.lead', { range, client: week.operation.name }) : t('wk.leadWaiting', { range, client: week.operation.name })}
        actions={
          <div className="row review-actions">
            {/* Without the report its notice has the upload button: one button, not two (Dec 16 2026). */}
            {hasReport && upload()}
            {hasReport && <ApproveDays operation={week.operation.code} from={week.week.start} to={addDays(week.week.start, 6)} version={week} initial={week.approval} />}
          </div>
        } />
      <ReviewTabs start={week.week.start} version={week} initial={week.reviewTabs} />
      <ReviewPeriod client={week.operation.code} mode="week" from={week.week.start} />
      {/* Without this week's report there's no Exceptions panel: older open differences show here. */}
      {!hasReport && week.olderOpen > 0 && (
        <p className="notice" role="note" style={{ margin: 0 }}><WarningDiamond size={22} />
          <span>{t(week.olderOpen === 1 ? 'wk.olderOpenOne' : 'wk.olderOpen', { count: week.olderOpen, client: week.operation.name })}{' '}
            <Link to="/reviews/pending" search={{ to: addDays(week.week.start, -1), client: week.operation.code } as never}>{t('wk.olderOpenSee')}</Link></span>
        </p>
      )}
      <input ref={fileInput} type="file" accept={REPORT_ACCEPT} hidden onChange={onFile} aria-label={t('wk.upload')} />
      {error && <p role="alert" className="notice" style={{ margin: 0 }}><WarningDiamond size={22} />{error}</p>}
      {repeat && <RepeatDialog preview={repeat.preview} client={week.operation.name} byRoute={true} onClose={() => setRepeat(null)}
        onChoose={(again) => { const r = repeat; setRepeat(null); void send(r.file, r.columnOverride, again); }} />}
      {week.locked && <p className="notice notice-info" style={{ margin: 0 }}>{t('wk.locked')}</p>}
      {reading ? <ReadingSteps fileName={reading} />
        : outcome?.status === 'layout_changed' ? (
          <ImportNotice title={t('imp.layoutTitle')} actions={<>
            {outcome.suggestions.filter((s) => s.header).map((s) => (
              <Button key={s.field} variant="primary" onClick={() => pending && send(pending, { [s.field]: s.header! })}>{t('imp.useColumn', { header: s.header! })}</Button>
            ))}
            {upload('hs.uploadOther')}
          </>}>
            {outcome.suggestions.map((s) => (
              <p key={s.field} style={{ margin: 0 }}>{t('imp.layoutMissing', { column: s.column })} {s.header ? t('imp.layoutSuggest', { header: s.header }) : t('imp.layoutNoSuggest')}</p>
            ))}
            <p className="muted" style={{ margin: 0 }}>{t('imp.nothingSaved')}</p>
          </ImportNotice>
        ) : outcome?.status === 'failed' ? (
          <ImportNotice title={t(`imp.failed.${outcome.reason}`, { dates: (outcome.dates ?? []).map((d) => f.date(d, { month: 'short', day: 'numeric' })).join(', ') })} actions={upload('hs.uploadOther')} />
        ) : !hasReport ? (
          <ImportNotice tone="info" title={t('wk.waitingTitle', { range, client: week.operation.name })} actions={upload('hs.uploadYourself', true)}>
            <p style={{ margin: 0 }}>{t('wk.waitingBody')}</p>
            {week.lastImportAt && <p className="muted" style={{ margin: 0 }}>{t('imp.lastArrived', { when: f.dateTime(week.lastImportAt) })}</p>}
          </ImportNotice>
        ) : null}

      {hasReport && <>
        <Panel>
          <Figures items={[
            { label: t('wk.piecesInReport'), value: f.number(week.summary.pieces), note: t('wk.routesDays', { routes: week.summary.routes, days: week.summary.routeDays }) },
            { label: t('wk.matched'), value: t('wk.matchedValue', { n: week.summary.matched, total: week.summary.routeDays }), note: t('wk.fromLists') },
            { label: t('wk.contractorDays'), value: f.number(week.summary.contractorRouteDays), note: week.summary.contractorRoutes.length ? t('wk.routesList', { routes: week.summary.contractorRoutes.join(', ') }) : undefined },
            { label: t('wk.exceptions'), value: <span className="row" style={{ gap: 8 }}>{open.length > 0 && <WarningDiamond size={26} />}{week.summary.open}</span>, note: open.length ? t('wk.payrollWaits') : t('wk.allClear') },
          ]} />
        </Panel>
        <div className="week-layout">
          <Grid week={week} day={day} onDay={setDay} />
          <Panel title={t('wk.exceptions')} id="exceptions" aside={open.length > 0 && <span className="muted">{t('wk.openCount', { count: week.summary.open })}</span>}>
            {/* Notes that used to be yellow banners above the page live with the exceptions (client request, Dec 9 2026). */}
            {week.olderOpen > 0 && (
              <div className="ex-note">
                <WarningDiamond size={18} />
                <div className="stack" style={{ gap: 8 }}>
                  <span>{t(week.olderOpen === 1 ? 'wk.olderOpenOne' : 'wk.olderOpen', { count: week.olderOpen, client: week.operation.name })}</span>
                  <span><Link className={buttonClass('secondary', 'sm')} to="/reviews/pending" search={{ to: addDays(week.week.start, -1), client: week.operation.code } as never}>{t('wk.olderOpenButton')}</Link></span>
                </div>
              </div>
            )}
            {week.noCode.length > 0 && <NoCodeList week={week} approved={week.approval.approved} />}
            {open.length === 0 ? <p className="panel-body muted" style={{ margin: 0 }}>{t('wk.noExceptions')}</p> : (
              <>
                {day && <p className="panel-body row" style={{ margin: 0, paddingBottom: 0, gap: 8, justifyContent: 'space-between' }}><strong>{t('wk.dayFilter', { day: f.date(day, { weekday: 'long', day: 'numeric', month: 'short' }) })}</strong><Button size="sm" onClick={() => setDay(null)}>{t('wk.dayFilterAll')}</Button></p>}
                {!day && <NoPiecesBulk week={week} />}
                {shownOpen.length ? <ExceptionList items={shownOpen} week={week} /> : <p className="panel-body muted" style={{ margin: 0 }}>{t('wk.noExceptions')}</p>}
              </>
            )}
            {open.some((e) => e.type === 'low_pieces' || e.type === 'no_pieces') && <p className="panel-body muted" style={{ margin: 0, paddingTop: 12, fontSize: 13.5 }}>{t('wk.askHint', { client: week.operation.name })}</p>}
            <ResolvedList items={week.exceptions.filter((e) => e.status === 'resolved')} />
          </Panel>
        </div>
        <RecordEdits operation={week.operation.code} edits={week.edits} />
      </>}
    </>
  );
}

/**
 * People on the daily list with no driver code (client request, Dec 9 2026): each one gets its code right here,
 * the same as in Daily operations; the check runs again and their pieces join payroll.
 */
function NoCodeList({ week, approved }: { week: Week; approved: string[] }) {
  const t = useT();
  return (
    <div className="ex-note">
      <WarningDiamond size={18} />
      <div className="stack" style={{ gap: 8, flex: 1, minWidth: 0 }}>
        <span>{week.noCode.length === 1 ? t('wk.noCodeIntroOne') : t('wk.noCodeIntro', { count: week.noCode.length })}</span>
        <ul className="nocode-list">
          {week.noCode.map((p) => <NoCodeRow key={p.executionId} person={p} week={week} locked={approved.includes(p.date)} />)}
        </ul>
        <datalist id="nocode-codes">{week.grid.map((g) => <option key={g.route} value={g.route} />)}</datalist>
      </div>
    </div>
  );
}

function NoCodeRow({ person, week, locked }: { person: Week['noCode'][number]; week: Week; locked: boolean }) {
  const t = useT();
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const day = f.date(person.date, { weekday: 'short', day: 'numeric', month: 'short' });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) return;
    setBusy(true); setError(null);
    try {
      const res = await giveCode({ data: { date: person.date, from: { executionId: person.executionId }, to: { newCode: code }, operation: week.operation.code } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      toast(t('wk.noCodeSaved', { name: person.name, code: code.trim().toUpperCase(), day }));
      await router.invalidate();
    } catch {
      setError(t('error.generic'));
    } finally { setBusy(false); }
  };
  return (
    <li>
      <span><strong>{person.name}</strong> · {day}</span>
      {/* An approved day is locked: taking the approval back opens it again. */}
      {locked
        ? <span className="muted" title={t('wk.noCodeLockedHint')}>{t('wk.noCodeLocked')}</span>
        : week.canResolve && !open && <Button size="sm" onClick={() => setOpen(true)}>{t('wk.noCodeGive')}</Button>}
      {open && (
        <form className="row nocode-form" onSubmit={save}>
          <label className="visually-hidden" htmlFor={inputId}>{t('wk.noCodeLabel', { name: person.name, day })}</label>
          <input id={inputId} className="input" list="nocode-codes" autoCapitalize="characters" spellCheck={false} autoFocus placeholder="9000A"
            value={code} onChange={(e) => setCode(e.target.value)} aria-invalid={!!error || undefined} />
          <Button type="submit" size="sm" variant="primary" disabled={busy || !code.trim()}>{t('wk.noCodeSave')}</Button>
          <Button size="sm" onClick={() => { setOpen(false); setError(null); }}>{t('common.cancel')}</Button>
          {error && <span role="alert" className="field-error" style={{ flexBasis: '100%' }}>{error}</span>}
        </form>
      )}
    </li>
  );
}

function Grid({ week, day, onDay }: { week: Week; day: string | null; onDay: (d: string | null) => void }) {
  // A highlighted number opens that difference with its solutions (client request, Dec 9 2026).
  const [detail, setDetail] = useState<{ route: string; date: string; flagged: boolean } | null>(null);
  const here = detail ? week.exceptions.filter((e) => e.status === 'open' && e.route === detail.route && e.date === detail.date) : [];
  // The reported code of a "wrong driver code" pair is shown through the card that holds both.
  const shown = here.flatMap((e) => (e.pairedWith ? week.exceptions.filter((x) => x.id === e.pairedWith) : [e]));
  // The cell's last exception solved: its window closes (the change is saved; nothing else is asked).
  useEffect(() => { if (detail?.flagged && shown.length === 0) setDetail(null); }, [detail, shown.length]);
  const t = useT();
  const f = useFormat();
  return (
    <Panel title={t('wk.gridTitle')} id="grid" aside={<span className="row muted" style={{ gap: 6, fontSize: 13.5 }}><span className="legend-flag" aria-hidden="true" />{t('wk.gridLegend')}</span>}>
      <div className="table-wrap">
        <table className="grid-table">
          <caption className="visually-hidden">{t('wk.gridCaption', { client: week.operation.name })}</caption>
          <thead>
            <tr>
              <th scope="col">{t('wk.route')}</th><th scope="col">{t('wk.driver')}</th>
              {week.days.map((d) => (
                <th key={d} scope="col" className={`cell${day === d ? ' day-on' : ''}`}>
                  <button type="button" className="day-btn" aria-pressed={day === d} title={t('wk.dayFilterHint')} onClick={() => onDay(day === d ? null : d)}><span className="date-head"><span>{week.approved.includes(d) && <span className="ok-mark" aria-hidden="true">✓ </span>}{f.date(d, { weekday: 'short' })}</span><span>{f.date(d, { day: 'numeric', month: 'short' })}</span>{week.approved.includes(d) && <span className="visually-hidden">{t('ad.approvedMark')}</span>}</span></button>
                </th>
              ))}
              <th scope="col" className="cell">{t('wk.week')}</th>
            </tr>
          </thead>
          <tbody>
            {week.grid.map((g) => {
              return (
                <tr key={g.route}>
                  <th scope="row" style={{ fontWeight: 400 }}><RoutePlate code={g.route} size="sm" /></th>
                  <td>{g.missingDay ? t('wk.missingDay', { day: f.date(g.missingDay, { weekday: 'long' }) }) : g.driver ?? (g.drivers > 1 ? t('wk.twoDrivers', { n: g.drivers }) : '–')}</td>
                  {g.cells.map((c, i) => {
                    // A difference opens its solutions; the owner can also open any reported number to correct it.
                    const open = g.flags[i] || g.marks[i] || (week.canCorrect && c != null);
                    return (
                      <td key={i} className={`cell${c == null ? ' empty' : ''}${g.flags[i] ? ' flag' : ''}${g.marks[i] ? ' edited' : ''}${day === week.days[i] ? ' day-on' : ''}${day && day !== week.days[i] ? ' day-off' : ''}`}>
                        {open
                          ? <button type="button" className={`cell-btn${g.flags[i] ? '' : ' plain'}`} title={t(g.flags[i] ? 'wk.cellHint' : 'wk.cellEditHint')} onClick={() => setDetail({ route: g.route, date: week.days[i]!, flagged: !!g.flags[i] })}>
                              {c == null ? '–' : f.number(c)}<EditMark kind={g.marks[i]} />{g.flags[i] && <span className="visually-hidden"> ({t('wk.flagged')}. {t('wk.cellHint')})</span>}
                            </button>
                          : c == null ? '–' : f.number(c)}
                      </td>
                    );
                  })}
                  <td className="cell"><strong>{f.number(g.total)}</strong></td>
                </tr>
              );
            })}
            <tr className="total-row">
              <th scope="row">{t('wk.total')}</th><td />
              {week.dailyTotals.map((n, i) => <td key={i} className="cell">{f.number(n)}</td>)}
              <td className="cell">{f.number(week.summary.pieces)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {detail && (
        <Dialog open onClose={() => setDetail(null)} title={t('wk.cellTitle', { route: detail.route, day: f.date(detail.date, { weekday: 'long', month: 'long', day: 'numeric' }) })}>
          <div className="stack" style={{ gap: 16 }}>
            {shown.length > 0 && <ExceptionList items={shown} week={week} />}
            <CorrectionSection key={`${detail.route}-${detail.date}`} behindLink={detail.flagged} refTo={{ operation: week.operation.code, date: detail.date, route: detail.route }} />
          </div>
        </Dialog>
      )}
    </Panel>
  );
}
