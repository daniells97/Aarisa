import { Fragment, useRef, useState } from 'react';
import { z } from 'zod';
import { Link, createFileRoute, notFound, useRouter, redirect } from '@tanstack/react-router';
import { useLocale, useT, type MessageKey } from '~/i18n';
import { addDays, weekStart } from '~/domain/dates';
import { classifyStem, getHovershipWeek, resolveHovershipCode, saveBonus, uploadHovershipReport } from '~/server/hovership-fns';
import { getSetup } from '~/server/setup-fns';
import type { ImportOutcome } from '~/server/imports';
import {
  Button, Figures, Icon, ImportNotice, PageHead, Panel, ReadingSteps, SelectField, TextField, WarningDiamond,
  buttonClass, centsToInput, parseAmount, useFormat, useToast,
} from '~/ui';

import { ReviewTabs } from '~/ui/ReviewTabs';
import { getDayApproval, getReviewSummary } from '~/server/tforce-fns';
import { ReviewPeriod } from '~/ui/ReviewPeriod';
import { EditMark, RecordEdits, ReportRecord } from '~/ui/ReportRecord';
import { Dialog } from '~/ui/Dialog';
import { ApproveDays } from '~/ui/ApproveDays';
import { RepeatDialog } from '~/ui/RepeatDialog';
import type { RepeatPreview } from '~/server/imports';
import { DriverDialog, type DriverFormInput } from '~/ui/DriverForm';
import { REPORT_ACCEPT, readReportFile } from '~/ui/reportFile';

type Week = Awaited<ReturnType<typeof getHovershipWeek>>;

export const Route = createFileRoute('/_app/hovership/week/$weekId')({
  beforeLoad: ({ params, search }) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.weekId) || Number.isNaN(Date.parse(params.weekId))) throw notFound();
    // Any day goes to its week (Sunday to Saturday since AAR-004): old links that start on a Monday still work.
    if (weekStart(params.weekId) !== params.weekId) throw redirect({ to: '/hovership/week/$weekId', params: { weekId: weekStart(params.weekId) }, search, replace: true });
  },
  validateSearch: z.object({ op: z.string().regex(/^[a-z0-9_]{1,40}$/).optional() }),
  loaderDeps: ({ search }) => ({ op: search.op }),
  // The client tabs load with the page, so a reload doesn't show the page first and push it down after (Dec 9 2026).
  loader: async ({ params, deps }) => {
    const [week, reviewTabs] = await Promise.all([getHovershipWeek({ data: { start: params.weekId, operation: deps.op } }), getReviewSummary({ data: { start: params.weekId } })]);
    const approval = await getDayApproval({ data: { operation: week.operation.code, from: params.weekId, to: addDays(params.weekId, 6) } });
    return { ...week, reviewTabs, approval };
  },
  component: HovershipWeek,
});

const MAX_BYTES = 5_000_000;

function HovershipWeek() {
  const t = useT();
  const f = useFormat();
  const week = Route.useLoaderData();
  const router = useRouter();
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [pending, setPending] = useState<{ fileName: string; text: string; xlsx?: boolean } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const range = `${f.date(week.week.start, { month: 'long', day: 'numeric' })} – ${f.date(week.week.end, { month: 'long', day: 'numeric' })}`;
  const which = week.week.start === week.period.start ? t('hs.first') : t('hs.second');

  const [repeat, setRepeat] = useState<{ preview: RepeatPreview; file: { fileName: string; text: string; xlsx?: boolean }; columnOverride?: Record<string, string> } | null>(null);
  const send = async (file: { fileName: string; text: string; xlsx?: boolean }, columnOverride?: Record<string, string>, again?: 'replace' | 'new_only') => {
    setUploadError(null);
    setOutcome(null);
    setReading(file.fileName);
    try {
      const res = await uploadHovershipReport({ data: { ...file, columnOverride, operation: week.operation.code, repeat: again } });
      if (!res.ok) return setUploadError(t(`error.${res.code}` as MessageKey));
      // Days already loaded: nothing saved yet; the window asks what to do.
      if (res.value.status === 'repeated') return setRepeat({ preview: res.value, file, columnOverride });
      if ((res.value.status === 'done' || res.value.status === 'partial') && res.value.replaced?.dates.length) toast(t('rep.replaced', { count: res.value.replaced.dates.length }));
      setOutcome(res.value);
      setPending(res.value.status === 'layout_changed' ? file : null);
      if (res.value.status === 'done' || res.value.status === 'partial') toast(t('imp.imported', { rows: res.value.rows }));
      await router.invalidate();
    } catch {
      setUploadError(t('error.generic'));
    } finally {
      setReading(null);
    }
  };

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_BYTES) return setUploadError(t('error.file_too_big'));
    const read = await readReportFile(file);
    if (!read) return setUploadError(t('error.not_csv'));
    await send(read);
  };

  const uploadButton = (label: MessageKey = 'hs.upload', primary = false) => week.canImport && (
    <Button variant={primary ? 'primary' : 'secondary'} onClick={() => fileInput.current?.click()} disabled={reading != null}>
      <Icon name="upload" width={18} height={18} />{t(label)}
    </Button>
  );

  return (
    <>
      <PageHead
        stacked
        title={t('nav.reviews')}
        lead={t('hs.lead', { range, which, period: f.date(week.period.start, { month: 'long', day: 'numeric' }) })}
        actions={
          <div className="row review-actions">
            {(week.importState || week.drivers.length > 0) && uploadButton()}
            <ApproveDays operation={week.operation.code} from={week.week.start} to={addDays(week.week.start, 6)} version={week} initial={week.approval} />
          </div>
        }
      />
      <ReviewTabs start={week.week.start} version={week} initial={week.reviewTabs} />
      <ReviewPeriod client={week.operation.code} mode="week" from={week.week.start} />
      <input ref={fileInput} type="file" accept={REPORT_ACCEPT} hidden onChange={onFile} aria-label={t('hs.upload')} />
      {uploadError && <p role="alert" className="notice" style={{ margin: 0 }}><WarningDiamond size={22} />{uploadError}</p>}
      {repeat && <RepeatDialog preview={repeat.preview} client={week.operation.name} byRoute={false} onClose={() => setRepeat(null)}
        onChoose={(again) => { const r = repeat; setRepeat(null); void send(r.file, r.columnOverride, again); }} />}
      {week.locked && <p className="notice notice-info" style={{ margin: 0 }}>{t('hs.locked')}</p>}

      <ImportState week={week} range={range} reading={reading} outcome={outcome}
        onUseColumn={(field, header) => pending && send(pending, { [field]: header })}
        uploadButton={uploadButton} />

      {week.drivers.length > 0 && <WeekFigures week={week} />}
      <HovershipExceptions week={week} />
      {week.stemToReview.length > 0 && <StemReview week={week} />}
      {week.drivers.length > 0 ? <DriversTable week={week} /> : !reading && week.importState && <Panel><p className="panel-body" style={{ paddingTop: 20, margin: 0 }}>{t('hs.noData', { client: week.operation.name })}</p></Panel>}
      <RecordEdits operation={week.operation.code} edits={week.edits} />
      {week.drivers.length > 0 && (
        <div className="grid-2" style={{ alignItems: 'start' }}>
          {week.showMoney && <LostMoney week={week} />}
          <RatesUsed week={week} />
        </div>
      )}
    </>
  );
}

/** STEM that arrived with no known zone, no reason, or an unusual amount: someone says what it is (owner decision, Oct 18, 2026). */
function StemReview({ week }: { week: Week }) {
  const t = useT();
  const f = useFormat();
  return (
    <Panel title={t('stem.reviewTitle', { count: week.stemToReview.length })} id="stem-review">
      <div className="panel-body stack">
        <p className="muted" style={{ margin: 0 }}>{t('stem.reviewLead')}</p>
        {week.stemToReview.map((r) => (
          <div key={r.id} className="code-row">
            <div>
              <strong className="num">{f.money(r.amountCents)}</strong> · {f.date(r.date, { weekday: 'short', month: 'short', day: 'numeric' })}
              <span className="sub">{r.reason ? t('stem.arrivedAs', { reason: r.reason }) : t('stem.noReason')}{r.unusual ? ` · ${t('stem.unusual')}` : ''}</span>
            </div>
            {week.canClassifyStem && <StemClassify id={r.id} zones={week.zones} />}
          </div>
        ))}
      </div>
    </Panel>
  );
}

function StemClassify({ id, zones }: { id: string; zones: Week['zones'] }) {
  const t = useT();
  const router = useRouter();
  const toast = useToast();
  const [choice, setChoice] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const classification = choice === 'new' ? { newZone: text } : choice === 'lump' ? { lumpAdjustment: text } : { zoneId: choice };
    setBusy(true);
    try {
      const res = await classifyStem({ data: { id, classification } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      toast(t('stem.saved'));
      await router.invalidate();
    } catch {
      setError(t('error.generic'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="row" style={{ alignItems: 'flex-end' }}>
      <SelectField label={t('stem.whatIsIt')} required value={choice} onChange={(e) => { setChoice(e.target.value); setText(''); }}>
        <option value="" />
        {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
        <option value="new">{t('stem.newZone')}</option>
        <option value="lump">{t('stem.lump')}</option>
      </SelectField>
      {(choice === 'new' || choice === 'lump') && (
        <TextField label={t(choice === 'new' ? 'stem.newZoneName' : 'stem.lumpNote')} required maxLength={choice === 'new' ? 80 : 200}
          value={text} onChange={(e) => setText(e.target.value)} />
      )}
      <Button type="submit" variant="primary" disabled={busy}>{t('stem.save')}</Button>
      {error && <p className="notice" role="alert" style={{ margin: 0 }}><WarningDiamond size={20} />{error}</p>}
    </form>
  );
}

function ImportState({ week, range, reading, outcome, onUseColumn, uploadButton }: {
  week: Week; range: string; reading: string | null; outcome: ImportOutcome | null;
  onUseColumn: (field: string, header: string) => void; uploadButton: (label?: MessageKey, primary?: boolean) => React.ReactNode;
}) {
  const t = useT();
  const f = useFormat();
  if (reading) return <ReadingSteps fileName={reading} />;

  if (outcome?.status === 'failed') {
    return (
      <ImportNotice title={t(`imp.failed.${outcome.reason}`, { dates: (outcome.dates ?? []).map((d) => f.date(d, { month: 'short', day: 'numeric' })).join(', ') })}
        actions={uploadButton('hs.uploadOther')} />
    );
  }

  if (outcome?.status === 'layout_changed') {
    return (
      <ImportNotice title={t('imp.layoutTitle')} actions={<>
        {outcome.suggestions.filter((s) => s.header).map((s) => (
          <Button key={s.field} variant="primary" onClick={() => onUseColumn(s.field, s.header!)}>{t('imp.useColumn', { header: s.header! })}</Button>
        ))}
        {uploadButton('hs.uploadOther')}
      </>}>
        {outcome.suggestions.map((s) => (
          <p key={s.field} style={{ margin: 0 }}>
            {t('imp.layoutMissing', { column: s.column })} {s.header ? t('imp.layoutSuggest', { header: s.header }) : t('imp.layoutNoSuggest')}
          </p>
        ))}
        <p className="muted" style={{ margin: 0 }}>{t('imp.nothingSaved')}</p>
      </ImportNotice>
    );
  }

  if (!week.importState && week.drivers.length === 0) {
    return (
      <ImportNotice tone="info" title={t('imp.waitingTitle', { range, client: week.operation.name })} actions={uploadButton('hs.uploadYourself', true)}>
        <p style={{ margin: 0 }}>{t('imp.waitingBody')}</p>
        {week.lastImportAt && <p className="muted" style={{ margin: 0 }}>{t('imp.lastArrived', { when: f.dateTime(week.lastImportAt) })}</p>}
      </ImportNotice>
    );
  }

  // Unknown codes are in the Exceptions panel; no banner above (client request, Dec 9 2026).
  if (week.unknownCodes.length > 0) return null;

  const imp = week.importState;
  const problems = imp?.problems ?? {};
  return (
    <ImportNotice tone={problems.badLines?.length || problems.totalsMismatch?.length ? 'warn' : 'ok'}
      title={t('imp.doneTitle', { rows: week.totals.rows ?? 0, drivers: week.totals.drivers ?? 0 })}>
      {imp?.receivedAt && <p className="muted" style={{ margin: 0 }}>{t('imp.doneVia', { channel: t(`imp.channel.${imp.channel === 'email' ? 'email' : 'upload'}`), when: f.dateTime(imp.receivedAt) })}</p>}
      {!!problems.badLines?.length && <p style={{ margin: 0 }}>{t('imp.badLines', { count: problems.badLines.length, lines: problems.badLines.map((b) => b.line).join(', ') })}</p>}
      {!!problems.totalsMismatch?.length && <p style={{ margin: 0 }}>{t('imp.mismatch', { count: problems.totalsMismatch.length })}</p>}
      {!!week.stemToReview.length && <p style={{ margin: 0 }}>{t('imp.stemToReview', { count: week.stemToReview.length })}</p>}
    </ImportNotice>
  );
}

/** Open exceptions of the week, with the same cards as T-Force (client request, Dec 9 2026). */
function HovershipExceptions({ week }: { week: Week }) {
  const t = useT();
  if (!week.unknownCodes.length && !week.missingRates) return null;
  const n = week.unknownCodes.length;
  return (
    <Panel title={t('wk.exceptions')} id="exceptions" aside={n > 0 && <span className="muted">{n === 1 ? t('hs.ex.openOne') : t('wk.openCount', { count: n })}</span>}>
      {week.missingRates > 0 && <p className="ex-note"><WarningDiamond size={18} /><span>{t('hs.missingRates', { count: week.missingRates })}</span></p>}
      {n > 0 && <ul className="ex-list">
        {week.unknownCodes.map((c) => <UnknownCode key={c.exceptionId} code={c} canResolve={week.canResolve} />)}
      </ul>}
    </Panel>
  );
}

/** A driver code the portal doesn't know: a new person (the whole driver form, filled from the report) or someone already there. */
function UnknownCode({ code, canResolve }: { code: Week['unknownCodes'][number]; canResolve: boolean }) {
  const t = useT();
  const router = useRouter();
  const toast = useToast();
  const [mode, setMode] = useState<'new' | 'match' | null>(null);
  const [driverId, setDriverId] = useState('');
  const [drivers, setDrivers] = useState<{ id: string; fullName: string }[]>([]);
  const [contractors, setContractors] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dayText = code.days === 1 ? t('hs.ex.dayOne') : t('hs.ex.days', { count: code.days });

  const open = async (m: 'new' | 'match') => {
    setBusy(true);
    try {
      const setup = await getSetup();
      setDrivers(setup.drivers.filter((d) => d.active));
      setContractors(setup.contractors.filter((c) => c.active));
      setMode(m);
    } finally {
      setBusy(false);
    }
  };
  const done = async () => {
    toast(t('imp.resolved', { code: code.code }));
    await router.invalidate();
  };
  const saveNew = async (driver: DriverFormInput) => {
    const res = await resolveHovershipCode({ data: { exceptionId: code.exceptionId, resolution: { action: 'new_driver', fullName: driver.fullName, driver } } });
    if (!res.ok) return res;
    return { ok: true as const, value: { id: res.value, name: driver.fullName } };
  };
  const submitMatch = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await resolveHovershipCode({ data: { exceptionId: code.exceptionId, resolution: { action: 'match', driverId } } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      await done();
    } catch {
      setError(t('error.generic'));
    }
  };
  return (
    <li className="ex-card">
      {mode === 'new' && (
        <DriverDialog initial={{ fullName: code.name ?? '', hovershipCode: code.code, worksHovership: true, worksTforce: false }} contractors={contractors}
          save={saveNew} onSaved={done} onClose={() => setMode(null)} />
      )}
      <div className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
        <WarningDiamond size={24} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="row" style={{ gap: 8 }}><span className="code-tag num">{code.code}</span><strong>{t('hs.ex.unknownCode', { code: code.code })}</strong></div>
          <p style={{ margin: '6px 0 0', color: 'var(--ink-3)' }}>
            {code.name ? t('hs.ex.unknownCodeBody', { name: code.name, days: dayText, packages: code.packages }) : t('hs.ex.unknownCodeBodyNoName', { days: dayText, packages: code.packages })}
          </p>
        </div>
      </div>
      {canResolve && mode !== 'match' && (
        <div className="row ex-actions">
          <Button variant="primary" disabled={busy} onClick={() => open('new')}>{t('imp.addNewDriver')}</Button>
          <Button disabled={busy} onClick={() => open('match')}>{t('imp.matchDriver')}</Button>
        </div>
      )}
      {mode === 'match' && (
        <form onSubmit={submitMatch} className="row ex-actions" style={{ alignItems: 'flex-end' }}>
          <SelectField label={t('imp.matchLabel', { code: code.code })} required value={driverId} onChange={(e) => setDriverId(e.target.value)}>
            <option value="" />
            {drivers.map((d) => <option key={d.id} value={d.id}>{d.fullName}</option>)}
          </SelectField>
          <Button type="submit" variant="primary">{t('imp.saveMatch')}</Button>
          <Button onClick={() => setMode(null)}>{t('common.cancel')}</Button>
          {error && <p role="alert" className="field-error" style={{ margin: 0, flexBasis: '100%' }}>{error}</p>}
        </form>
      )}
    </li>
  );
}

function WeekFigures({ week }: { week: Week }) {
  const t = useT();
  const f = useFormat();
  const x = week.totals;
  return (
    <Panel>
      <Figures items={[
        { label: t(week.shows.tiers ? 'hs.tier13' : 'hs.packages'), value: f.number(x.t13 ?? 0) },
        ...(week.shows.tier4 ? [{ label: t('hs.tier4'), value: f.number(x.t4 ?? 0) }] : []),
        ...(week.shows.stops ? [{ label: t('hs.stat'), value: f.number(x.stat ?? 0) }] : []),
        { label: t('hs.bonuses'), value: f.money(x.bonusCents) },
        week.showMoney
          ? { label: t('hs.profit'), value: <span className={(x.operationProfitCents ?? 0) < 0 ? 'neg' : undefined}>{f.money(x.operationProfitCents)}</span>, note: t('hs.profitNote', { stem: f.money(x.stemCents) }) }
          : { label: t('hs.driverPay'), value: f.money(x.driverPayCents) },
      ]} />
    </Panel>
  );
}

function DriversTable({ week }: { week: Week }) {
  const t = useT();
  const f = useFormat();
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<{ driverId: string; name: string; date: string } | null>(null);
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const money = week.showMoney;
  const x = week.totals;
  return (
    <Panel title={t('hs.driversTitle', { count: week.drivers.length })} id="drivers" aside={week.canEditBonus && <span className="muted">{t('hs.bonusOnly')}</span>}>
      {money && <p className="panel-body muted" style={{ margin: 0, fontSize: 13.5 }}>{t('hs.marginNote')}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">{t('hs.driver')}</th><th scope="col" className="r">{t('hs.days')}</th>
              <th scope="col" className="r">{t(week.shows.tiers ? 'hs.t13' : 'hs.packages')}</th>{week.shows.tier4 && <th scope="col" className="r">{t('hs.t4')}</th>}{week.shows.stops && <th scope="col" className="r">{t('hs.statCol')}</th>}
              <th scope="col" className="r">{t('hs.routePay')}</th><th scope="col" className="r">{t('hs.bonus')}</th>
              <th scope="col" className="r">{t('hs.driverTotal')}</th>{money && <th scope="col" className="r">{t('hs.margin')}</th>}
            </tr>
          </thead>
          <tbody>
            {week.drivers.map((d) => {
              const isOpen = open.has(d.driverId);
              return (
                <Fragment key={d.driverId}>
                  <tr>
                    <td>
                      <button type="button" className="linklike" aria-expanded={isOpen} onClick={() => toggle(d.driverId)}
                        aria-label={t(isOpen ? 'hs.hideDays' : 'hs.showDays', { name: d.name })}>
                        <Icon name="chevronDown" width={16} height={16} style={{ transform: isOpen ? 'none' : 'rotate(-90deg)' }} />
                        <span><strong>{d.name}</strong><span className="sub">{d.code}</span></span>
                      </button>
                    </td>
                    <td className="r num">{d.days.length}</td>
                    <td className="r num">{f.number(d.t13 ?? 0)}</td>{week.shows.tier4 && <td className="r num">{f.number(d.t4 ?? 0)}</td>}{week.shows.stops && <td className="r num">{f.number(d.stat ?? 0)}</td>}
                    <td className="r num">{f.money(d.routePayCents)}</td><td className="r num">{f.money(d.bonusCents)}</td>
                    <td className="r num"><strong>{f.money(d.driverPayCents)}</strong></td>
                    {money && <td className={`r num${(d.marginCents ?? 0) < 0 ? ' neg' : ''}`}>{f.money(d.marginCents)}</td>}
                  </tr>
                  {isOpen && d.days.map((day) => (
                    <tr key={day.date} className="day-row">
                      <td className="rr-day-cell">
                        <span className="rr-day">
                          <span className="rr-date">{f.date(day.date, { weekday: 'short', month: 'short', day: 'numeric' })}<EditMark kind={day.mark} /></span>
                          {(week.canCorrect || day.mark) && (
                            <button type="button" className="linklike rr-open" aria-label={t('rr.correctDayLabel', { name: d.name, day: f.date(day.date, { weekday: 'long', month: 'long', day: 'numeric' }) })}
                              onClick={() => setEditing({ driverId: d.driverId, name: d.name, date: day.date })}>{week.canCorrect ? t('rr.correctDay') : t('rr.open')}</button>
                          )}
                        </span>
                      </td>
                      <td />
                      <td className="r num">{day.t13}</td>{week.shows.tier4 && <td className="r num">{day.t4}</td>}{week.shows.stops && <td className="r num">{day.stat}</td>}
                      <td className="r num">{f.money(day.routePayCents)}</td>
                      <td className="r">
                        {week.canEditBonus
                          ? <BonusInput operation={week.operation.code} driverId={d.driverId} name={d.name} date={day.date} cents={day.bonusCents ?? 0} />
                          : <span className="num">{f.money(day.bonusCents)}</span>}
                      </td>
                      <td className="r num">{f.money(day.driverPayCents)}</td>
                      {money && <td className={`r num${(day.marginCents ?? 0) < 0 ? ' neg' : ''}`}>{f.money(day.marginCents)}</td>}
                    </tr>
                  ))}
                </Fragment>
              );
            })}
            <tr className="total-row">
              <td>{t('hs.total')}</td><td className="r num">{x.rows}</td>
              <td className="r num">{f.number(x.t13 ?? 0)}</td>{week.shows.tier4 && <td className="r num">{f.number(x.t4 ?? 0)}</td>}{week.shows.stops && <td className="r num">{f.number(x.stat ?? 0)}</td>}
              <td className="r num">{f.money(x.routePayCents)}</td><td className="r num">{f.money(x.bonusCents)}</td>
              <td className="r num">{f.money(x.driverPayCents)}</td>
              {money && <td className={`r num${(x.marginSumCents ?? 0) < 0 ? ' neg' : ''}`}>{f.money(x.marginSumCents)}</td>}
            </tr>
          </tbody>
        </table>
      </div>
      {editing && (
        <Dialog open onClose={() => setEditing(null)} title={t('rr.dialogTitle', { what: editing.name, day: f.date(editing.date, { weekday: 'long', month: 'long', day: 'numeric' }) })}>
          <ReportRecord refTo={{ operation: week.operation.code, date: editing.date, driverId: editing.driverId }} />
        </Dialog>
      )}
    </Panel>
  );
}

function BonusInput({ operation, driverId, name, date, cents }: { operation: string; driverId: string; name: string; date: string; cents: number }) {
  const t = useT();
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  const [value, setValue] = useState(centsToInput(cents));
  const [error, setError] = useState(false);
  const save = async () => {
    const parsed = parseAmount(value);
    if (parsed === undefined) return setError(true);
    setError(false);
    const next = parsed ?? 0;
    if (next === cents) return;
    const res = await saveBonus({ data: { driverId, date, bonusCents: next, operation } });
    if (!res.ok) { toast(t(`error.${res.code}` as MessageKey)); setValue(centsToInput(cents)); return; }
    const dateLabel = f.date(date, { month: 'short', day: 'numeric' });
    toast(t('hs.bonusSaved', { name, date: dateLabel, amount: f.money(next) }), async () => {
      await saveBonus({ data: { driverId, date, bonusCents: cents, operation } });
      setValue(centsToInput(cents));
      await router.invalidate();
    });
    await router.invalidate();
  };
  return (
    <input className="input money-input num" inputMode="decimal" value={value} aria-invalid={error || undefined}
      aria-label={t('hs.bonusFor', { name, date: f.date(date, { month: 'long', day: 'numeric' }) })}
      onChange={(e) => setValue(e.target.value)} onBlur={save}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
  );
}

const LOST_SHOWN = 5;

function LostMoney({ week }: { week: Week }) {
  const t = useT();
  const f = useFormat();
  const [all, setAll] = useState(false);
  const shown = all ? week.lostMoney : week.lostMoney.slice(0, LOST_SHOWN);
  return (
    <Panel title={t('hs.lostTitle')} id="lost" aside={week.lostMoney.length > 0 && <span className="muted">{t('hs.lostCount', { count: week.lostMoney.length })}</span>}>
      <div className="panel-body">
        {week.lostMoney.length === 0 ? <p className="muted" style={{ margin: 0 }}>{t('hs.lostNone')}</p> : (
          <>
            {shown.map((d) => (
              <div key={`${d.driverId}-${d.date}`} className="lost">
                <WarningDiamond size={22} />
                <p style={{ margin: 0 }}>{t('hs.lostLine', {
                  name: d.name, date: f.date(d.date, { weekday: 'short', month: 'short', day: 'numeric' }),
                  packages: d.t13 + d.t4, bonus: f.money(d.bonusCents), margin: f.money(d.marginCents),
                })}</p>
              </div>
            ))}
            {week.lostMoney.length > LOST_SHOWN && (
              <Button size="sm" aria-expanded={all} onClick={() => setAll((a) => !a)}>
                {t(all ? 'hs.lostFewer' : 'hs.lostAll', { count: week.lostMoney.length })}
              </Button>
            )}
            <p className="muted" style={{ margin: '8px 0 0', fontSize: 13.5 }}>{t('hs.lostHint')}</p>
          </>
        )}
      </div>
    </Panel>
  );
}

function RatesUsed({ week }: { week: Week }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  return (
    <Panel title={t('hs.ratesTitle')} id="rates" aside={<Link to="/settings/rates">{t('hs.editRates')}</Link>}>
      <table>
        <thead><tr><th scope="col">{t('hs.item')}</th>{week.showMoney && <th scope="col" className="r">{t('rates.client')}</th>}<th scope="col" className="r">{t('hs.driver')}</th></tr></thead>
        <tbody>
          {week.rates.map((r) => (
            <tr key={r.item}>
              <td>{r.tier ?? (locale === 'es' && r.serviceEs ? r.serviceEs : r.service)}</td>
              {week.showMoney && <td className="r num">{r.missing ? t('hs.missing') : f.money(r.clientCents)}</td>}
              <td className="r num">{r.missing ? <span className="row" style={{ justifyContent: 'flex-end', gap: 6 }}><WarningDiamond size={18} />{t('hs.missing')}</span> : f.money(r.driverCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}
