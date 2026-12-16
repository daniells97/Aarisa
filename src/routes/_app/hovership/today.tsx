import { useEffect, useState } from 'react';
import { Link, createFileRoute, useRouter } from '@tanstack/react-router';
import { z } from 'zod';
import { useT, type MessageKey } from '~/i18n';
import { addDays, todayLA } from '~/domain/dates';
import { copyHovershipPrevious, removeHovershipRow, setHovershipRowStatus, sendHovershipList, addHovershipDriver, coverHovershipDriver, restoreHovershipDrivers, confirmHovershipUsual, getHovershipDay, saveHovershipRoutes, unconfirmHovershipUsual } from '~/server/hovership-fns';
import { Button, Dialog, Icon, PageHead, Panel, PersonPicker, Pill, RoutePlate, WarningDiamond, buttonClass, useFormat, useToast, type PillTone } from '~/ui';
import { DayTabs } from '~/ui/DayTabs';
import { PastDayGuard } from '~/ui/PastDayGuard';
import { PersonActions } from '~/ui/PersonActions';
import { NewRecord } from '~/ui/NewRecord';
import { NotesLoansButton } from '~/ui/NotesLoansButton';
import { DayLog } from '~/ui/DayLog';
import { getExtraJobs } from '~/server/extra-jobs-fns';
import { getDayNotesLoans } from '~/server/ledger-fns';
import { useNewPerson } from '~/ui/DriverForm';
import { RowRemove } from '~/ui/RowRemove';
import { SendListDialog } from '~/ui/SendListDialog';
import { can } from '~/domain/permissions';
import { useLineOrder } from '~/ui/useLineOrder';
import { SortSelect, SortTh } from '~/ui/SortControls';
import { StatusSelect, type RowStatus } from '~/ui/StatusSelect';
import { SortCodes } from '~/ui/SortCodes';
import { createSortCodeFromDay } from '~/server/setup-fns';

const FEW_CHANGES = 3;

export const Route = createFileRoute('/_app/hovership/today')({
  validateSearch: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }),
  loaderDeps: ({ search }) => ({ date: search.date ?? todayLA() }),
  loader: async ({ deps }) => {
    const [day, notes] = await Promise.all([getHovershipDay({ data: { date: deps.date } }), getDayNotesLoans({ data: { date: deps.date } })]);
    return { ...day, log: { jobs: await getExtraJobs({ data: { from: deps.date, to: deps.date, operation: day.operation.code } }), notes } };
  },
  component: HovershipTodayPage,
});

type Day = Awaited<ReturnType<typeof getHovershipDay>>;
type Row = Day['rows'][number];

// Same states as T-Force's list: usual (suggested), confirmed, changed; plus off and "no usual routes yet".
const STATUS: Record<Row['status'], { key: MessageKey; tone: PillTone }> = {
  proposed: { key: 'td.status.proposed', tone: 'waiting' },
  confirmed: { key: 'td.status.confirmed', tone: 'ok' },
  changed: { key: 'td.status.changed', tone: 'ok' },
  off: { key: 'hd.status.off', tone: 'bad' },
  covered: { key: 'td.status.changed', tone: 'ok' },
  none: { key: 'hd.status.none', tone: 'waiting' },
};

function HovershipTodayPage() {
  const t = useT();
  const f = useFormat();
  const day = Route.useLoaderData();
  // The day's changes: the latest few, the rest on "See all" (client request, Nov 30 2026).
  const [allChanges, setAllChanges] = useState(false);
  const router = useRouter();
  const toast = useToast();
  const [sending, setSending] = useState(false);
  // A route someone else already has today: asked whether the two share it (Dec 16 2026).
  const [sharing, setSharing] = useState<{ row: Row; ids: string[]; codes: string; who: string } | null>(null);
  const saveRoutes = async (r: Row, ids: string[], share = false) => {
    const res = await saveHovershipRoutes({ data: { date: day.date, driverId: r.driverId, sortCodeIds: ids, share } });
    if (!res.ok) {
      if (res.code !== 'route_taken' || share) return toast(t(`error.${res.code}` as MessageKey));
      const others = day.rows.filter((o) => o.driverId !== r.driverId && o.status !== 'off' && o.status !== 'covered');
      const added = ids.filter((id) => !r.sortCodes.some((s) => s.id === id) && others.some((o) => o.sortCodes.some((s) => s.id === id)));
      const codes = added.map((id) => day.options.sortCodes.find((s) => s.id === id)?.code ?? '').filter(Boolean);
      const who = [...new Set(others.filter((o) => o.sortCodes.some((s) => added.includes(s.id))).map((o) => o.name))];
      return setSharing({ row: r, ids, codes: codes.join(', '), who: who.join(', ') });
    }
    if (share) toast(t('hd.shareDone'));
    await router.invalidate();
  };
  const { session } = Route.useRouteContext();
  const canManageTeam = !!session.user && can(session.user.role, 'team.manage');
  const dateLabel = f.date(day.date, { weekday: 'short', month: 'short', day: 'numeric' });
  const time = (at: string) => f.time(at);
  const s = day.summary;
  // The new-record line: open when the list is empty, or after "+ Add record".
  const [adding, setAdding] = useState(false);
  // Phone (Dec 9 2026, same as T-Force): one line per person; tap it to edit. Lines to confirm open by themselves.
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const draftOpen = day.canEdit && (adding || day.rows.length === 0);

  // "Confirm and send list", as on T-Force: confirms the usual routes and emails the list to the people marked for it.
  // "Confirm usual": only confirms (with Undo); sending the list is its own button.
  const confirm = async () => {
    const res = await confirmHovershipUsual({ data: { date: day.date } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
    toast(t('hd.confirmedAll', { count: res.value }), unconfirm);
  };

  const send = async () => {
    const res = await sendHovershipList({ data: { date: day.date } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
    toast(!res.value.recipients ? t('td.listNoRecipients') : t(res.value.update ? 'td.listUpdateToast' : 'td.listSentToast', { count: res.value.sent }));
  };
  const unconfirm = async () => {
    const res = await unconfirmHovershipUsual({ data: { date: day.date } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
    toast(t('hd.unconfirmedAll', { count: res.value }));
  };



  // "Didn't work today": only this day (no routes), one tap, with Undo back to how the day was.
  // The status of a row, changeable in place: Confirmed (their routes), To confirm (back to the suggestion),
  // Didn't work today (no routes). With Undo back to how the day was.
  const statusCell = (r: Row) => {
    const value: RowStatus = r.status === 'off' || r.status === 'covered' ? 'off' : r.status === 'proposed' || r.status === 'none' ? 'proposed' : 'confirmed';
    const st = STATUS[r.status];
    if (!day.canEdit) return <Pill tone={st.tone}>{t(st.key)}</Pill>;
    const options = [
      { value: 'confirmed' as const, label: t('td.status.confirmed') },
      { value: 'proposed' as const, label: t('td.statusToConfirm') },
      { value: 'off' as const, label: t('hd.status.off') },
    ];
    return <StatusSelect value={value} label={t('td.statusOf', { name: r.name })} options={options} onChange={(v) => setRowStatus(r, v)} />;
  };
  // Every status change can be undone back to how the line was (routes, and whether they didn't work).
  const setRowStatus = async (r: Row, v: RowStatus) => {
    const previous = [{ driverId: r.driverId, sortCodeIds: r.sortCodes.map((x) => x.id), off: r.status === 'off', proposed: r.status === 'proposed' }];
    const res = await setHovershipRowStatus({ data: { date: day.date, driverId: r.driverId, status: v } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
    const label = v === 'off' ? t('hd.status.off') : v === 'proposed' ? t('td.statusToConfirm') : t('td.status.confirmed');
    toast(t('td.statusSet', { name: r.name, status: label }), async () => {
      const u = await restoreHovershipDrivers({ data: { date: day.date, previous } });
      if (!u.ok) return toast(t(`error.${u.code}` as MessageKey));
      await router.invalidate();
      toast(t('td.undone'));
    });
  };

  const offToday = (r: Row) => setRowStatus(r, 'off');

  // "Driver today", as on T-Force: someone else runs this person's routes today (Undo puts everyone back).
  // "+ New person…": the same form as Drivers and rates (on Hovership), then it covers the row.
  const [newPerson, newPersonDialog] = useNewPerson(day.options.contractors, { worksTforce: false, worksHovership: true });

  const cover = async (r: Row, by: { driverId: string } | { newName: string }) => {
    const res = await coverHovershipDriver({ data: { date: day.date, driverId: r.driverId, by } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
    const back = 'driverId' in by && by.driverId === r.driverId;
    toast(back ? t('hd.backToUsual', { name: r.name }) : t('hd.coveredToast', { name: r.name, by: res.value.name }), async () => {
      const u = await restoreHovershipDrivers({ data: { date: day.date, previous: res.value.previous } });
      if (!u.ok) return toast(t(`error.${u.code}` as MessageKey));
      await router.invalidate();
      toast(t('td.undone'));
    });
  };

  const picker = (r: Row) => (
    <PersonPicker value={`d:${r.today.driverId}`} options={{ drivers: day.options.drivers, contractors: [] }} disabled={!day.canEdit} allowNone={false}
      label={t('td.driverFor', { route: r.name, date: dateLabel })} state={r.status === 'covered' ? 'changed' : undefined}
      onPick={(v) => v.startsWith('d:') && v.slice(2) !== r.today.driverId && cover(r, { driverId: v.slice(2) })}
      onCreate={(name) => newPerson(name, (d) => cover(r, { driverId: d.id }))} />
  );

  // "+ Create a new route…" in the route picker: added to the contract's routes, then to this row.
  const createSortCode = async (code: string) => {
    const res = await createSortCodeFromDay({ data: { operation: day.operation.code, code } });
    if (!res.ok) { toast(t(`error.${res.code}` as MessageKey)); return null; }
    toast(t('td.sortCodeCreated', { code: res.value.code }));
    return res.value.id;
  };

  const routesOf = (r: Row) => r.status === 'covered' ? (
    <span className="sort-codes">{r.usual.map((u) => <span key={u.id} className="sort-chip">{u.code}</span>)}<span className="sort-hint">{t('hd.runBy', { name: r.today.name })}</span></span>
  ) : (
    <SortCodes onCreate={createSortCode} value={r.sortCodes} suggested={r.suggested} options={day.options.sortCodes} disabled={!day.canEdit} label={t('hd.routesOf', { name: r.name, date: dateLabel })}
      shared={r.shared.map((s) => s.id)}
      onChange={(ids) => void saveRoutes(r, ids)} />
  );
  // Shared routes stand out under the routes: with whom, and that the pieces get split later.
  const sharedNote = (r: Row) => r.shared.length > 0 && (
    <span className="shared-note">
      <WarningDiamond size={18} />
      <span>{r.shared.length === 1 ? t('hd.sharedWithOne', { who: r.shared[0]!.with.join(', ') }) : r.shared.map((s) => t('hd.sharedWith', { route: s.code, who: s.with.join(', ') })).join(' · ')}</span>
    </span>
  );

  // Under the name: where today's routes came from, and the usual ones when they differ.
  const about = (r: Row) => [
    r.setBy ? t(r.setBy.source === 'whatsapp' ? 'td.src.whatsapp' : 'td.src.manual', { time: time(r.setBy.at) }) + (r.setBy.user ? ` · ${r.setBy.user}` : '')
      : r.status === 'proposed' ? t('hd.src.usual') : t('hd.src.noUsual'),
    r.status === 'changed' && r.usual.length ? t('td.usualIs', { name: r.usual.map((u) => u.code).join(', ') }) : null,
    r.status === 'covered' ? t('hd.coveredBy', { name: r.today.name }) : null,
  ].filter(Boolean).join(' · ');

  const actions = (r: Row) => (
    <>
      <PersonActions driverId={r.driverId} name={r.name} date={day.date} op={day.operation.code} openNotes={r.openNotes} owedCents={r.owedCents} canLogExtra={day.canLogExtra} />
    </>
  );
  // The × on each row: "didn't work today" (only this day); on someone already off that day, off the Hovership list. With Undo.
  // The × on a line: the person didn't work today (kept for the history) and comes off the Hovership list,
  // so the line goes away. Undo puts both back.
  const removeX = (r: Row) => !day.canEdit ? null
    : <RowRemove label={t('td.removeFromDay', { name: r.name })} onClick={() => removeLine(r)} />;
  const removeLine = async (r: Row) => {
    const res = await removeHovershipRow({ data: { date: day.date, driverId: r.driverId } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
    toast(t('td.personRemoved', { name: r.name }), async () => {
      if (!res.value) return;
      const u = await restoreHovershipDrivers({ data: { date: day.date, previous: [res.value] } });
      if (!u.ok) return toast(t(`error.${u.code}` as MessageKey));
      await router.invalidate();
      toast(t('td.undone'));
    });
  };

  // "Copy the previous day": the last day's list comes in, to confirm.
  const copyPrevious = async () => {
    const res = await copyHovershipPrevious({ data: { date: day.date, operation: day.operation.code } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
    toast(res.value ? t('td.copiedPrevious', { count: res.value }) : t('td.copiedNone'));
  };


  // Lines keep their place while people work; a column can be chosen to sort by.
  const HRANK: Record<string, number> = { confirmed: 0, changed: 0, covered: 0, proposed: 1, none: 1, off: 2 };
  const order = useLineOrder(day.rows, (r) => r.driverId, {
    driver: (a, b) => a.name.localeCompare(b.name),
    code: (a, b) => (a.code ?? '\uffff').localeCompare(b.code ?? '\uffff'),
    route: (a, b) => (a.sortCodes[0]?.code ?? '\uffff').localeCompare(b.sortCodes[0]?.code ?? '\uffff'),
    status: (a, b) => (HRANK[a.status] ?? 9) - (HRANK[b.status] ?? 9),
  }, 'aarisa.sort.hovership');
  const sortLabels = { entry: t('sort.entry'), driver: t('sort.driver'), code: t('hd.sortCode'), route: t('sort.route'), status: t('sort.status') };
  const sentTime = day.sent ? f.time(day.sent.at) : '';
  return (
    <>
      {newPersonDialog}
      <Dialog open={!!sharing} onClose={() => setSharing(null)} title={t('hd.shareTitle', { route: sharing?.codes ?? '' })}
        footer={<>
          <Button onClick={() => setSharing(null)}>{t('hd.shareNo')}</Button>
          <Button variant="primary" onClick={() => { const s = sharing!; setSharing(null); void saveRoutes(s.row, s.ids, true); }}>{t('hd.shareYes')}</Button>
        </>}>
        <div className="stack" style={{ gap: 10 }}>
          <p style={{ margin: 0 }}>{t('hd.shareAsk', { route: sharing?.codes ?? '', who: sharing?.who ?? '', name: sharing?.row.name ?? '' })}</p>
          <p className="muted" style={{ margin: 0 }}>{t('hd.shareHint')}</p>
        </div>
      </Dialog>
      {sending && (
        <SendListDialog recipients={day.recipients} people={day.rows.length} withoutCode={0}
          sentAt={day.sent?.at ?? null} changed={!!day.sent?.changed} canManageTeam={canManageTeam}
          onSend={send} onClose={() => setSending(false)} />
      )}
      <PageHead stacked title={t('td.title')} lead={t('hd.lead', { client: day.operation.name })}
        actions={
          <div className="row">
            <div className="week-nav">
              <Link to="/hovership/today" search={{ date: addDays(day.date, -1) }} aria-label={t('td.prevDay')}><Icon name="chevronLeft" width={18} height={18} /></Link>
              <span className="num">{dateLabel}</span>
              <Link to="/hovership/today" search={{ date: addDays(day.date, 1) }} aria-label={t('td.nextDay')}><Icon name="chevronRight" width={18} height={18} /></Link>
            </div>
            <div className="today-buttons">
              {day.canEdit && <Button onClick={() => setAdding(true)}><Icon name="plus" width={18} height={18} />{t('td.addRecord')}</Button>}
              {day.canLogExtra && <Link to="/extra-jobs/new" search={{ date: day.date, op: day.operation.code, from: 'today' }} className={buttonClass()}>{t('td.logExtra')}</Link>}
              <NotesLoansButton drivers={day.options.drivers} />
            </div>
          </div>
        } />
      <DayTabs current={day.operation.code} date={day.date} />
      {!day.canEdit && <p className="notice notice-info" style={{ margin: 0 }}>{t('td.readOnly')}</p>}
      <PastDayGuard key={`${day.operation.code}-${day.date}`} date={day.date} canEdit={day.canEdit} client={day.operation.name} payroll={day.payroll}>

      <div className="row" role="list" aria-label={t('td.status')}>
        <span role="listitem"><Pill tone="ok">{t('hd.sumConfirmed', { count: s.confirmed + s.changed })}</Pill></span>
        {s.proposed > 0 && <span role="listitem"><Pill tone="waiting">{t('td.sumProposed', { count: s.proposed })}</Pill></span>}
        {s.none > 0 && <span role="listitem"><Pill tone="waiting">{t('hd.sumNone', { count: s.none })}</Pill></span>}
        {s.off > 0 && <span role="listitem"><Pill tone="bad">{t('hd.sumOff', { count: s.off })}</Pill></span>}
        <span role="listitem" className="muted">{t('hd.people', { count: s.drivers })}</span>
        {day.canEdit && (
          <span className="send-list">
            {day.rows.length === 0 && day.previous && day.previous.missing > 0 && <Button variant="primary" onClick={copyPrevious} className="confirm-all">{t('td.copyPrevious', { date: f.date(day.previous.date, { weekday: 'short', month: 'short', day: 'numeric' }) })}</Button>}
            {s.proposed > 0 && <Button variant="primary" onClick={confirm} className="confirm-all">{t('hd.confirmAll', { count: s.proposed })}</Button>}
            {s.proposed === 0 && s.usualConfirmed > 0 && <Button onClick={unconfirm}>{t('td.unconfirmAll', { count: s.usualConfirmed })}</Button>}
            {(!(day.rows.length === 0) || day.sent) && <Button variant={s.proposed === 0 && (!day.sent || day.sent.changed) ? 'primary' : 'secondary'} onClick={() => setSending(true)} className="confirm-all">
              {t(day.sent ? 'td.resendList' : 'td.sendList')}
            </Button>}
          </span>
        )}
      </div>
      {day.sent
        ? <p className="muted" style={{ margin: 0, fontSize: 14 }}>
            {t(day.sent.recipients ? 'td.listSent' : 'td.listSentNobody', { time: sentTime, name: day.sent.by ?? '', count: day.sent.recipients })}
            {day.sent.changed && <> <Pill tone="warn">{t('td.changedSinceSent')}</Pill></>}
          </p>
        : day.canEdit && day.rows.length > 0 && <p className="muted" style={{ margin: 0, fontSize: 14 }}>{t('hd.listHint')}{day.rows.length > 0 && day.previous && day.previous.missing > 0 && <> <Button size="sm" onClick={copyPrevious}>{t('td.copyMissing', { count: day.previous.missing, date: f.date(day.previous.date, { weekday: 'short', month: 'short', day: 'numeric' }) })}</Button></>}</p>}

      <div className="today-layout">
        <div className="today-list"><Panel>
          {day.rows.length === 0 && !draftOpen ? <div className="panel-body" style={{ paddingTop: 20, paddingBottom: 20 }}><p style={{ marginTop: 0 }}>{t(day.previous && day.previous.missing > 0 ? 'td.emptyDay' : 'hd.noPeople')}</p></div> : (
            <>
              <div className="table-wrap desktop-only">
                <table>
                  <thead><tr>
                    <SortTh label={t('td.person')} k="driver" sort={order.sort} choose={order.choose} />
                    <SortTh label={t('hd.code')} k="code" sort={order.sort} choose={order.choose} />
                    <SortTh label={t('td.sortCode')} k="route" sort={order.sort} choose={order.choose} />
                    <SortTh label={t('td.status')} k="status" sort={order.sort} choose={order.choose} />
                  </tr></thead>
                  <tbody>
                    {order.lines.map((r) => (
                      <tr key={r.driverId}>
                        <td>{picker(r)}<span className="sub">{r.status === 'covered' ? t('hd.coversFor', { name: r.name }) + ' · ' : ''}{about(r)}</span>{actions(r)}</td>
                        <td className="code-cell">{r.code ? <RoutePlate code={r.code} /> : <span className="cell-text muted">–</span>}</td>
                        <td>{routesOf(r)}{sharedNote(r)}</td>
                        <td><span className="status-cell">{statusCell(r)}{removeX(r)}</span></td>
                      </tr>
                    ))}
                    {draftOpen && <HovershipRecord day={day} dateLabel={dateLabel} layout="row" focus={adding} onCancel={() => setAdding(false)} />}
                  </tbody>
                </table>
              </div>
              <SortSelect sort={order.sort} choose={order.choose} labels={sortLabels} />
              <ul className="route-cards compact-cards phone-only">
                {order.lines.map((r) => {
                  const attention = r.status === 'proposed' || r.status === 'none';
                  const isOpen = opened[r.driverId] ?? (attention && day.canEdit);
                  return (
                    <li key={r.driverId} className={isOpen ? 'open' : undefined}>
                      <div className={`cc-head${attention ? ' cc-attention' : ''}`}>
                        <button type="button" className="cc-toggle" data-past-ok aria-expanded={isOpen}
                          onClick={() => setOpened((o) => ({ ...o, [r.driverId]: !isOpen }))}
                          aria-label={t(isOpen ? 'td.cc.close' : 'td.cc.open', { name: r.name })}>
                          <span className="cc-name">{r.name}</span>
                          <span className="cc-meta">
                            {r.code && <RoutePlate code={r.code} size="sm" />}
                            {r.sortCodes.length > 0 && <span className="cc-routes">{r.sortCodes.map((x, i) => (
                              <span key={x.id}>{i > 0 && ', '}{r.shared.some((s) => s.id === x.id)
                                ? <span className="cc-shared" title={t('hd.sharedPill')}>{x.code} ⇄<span className="visually-hidden"> {t('hd.sharedPill')}</span></span> : x.code}</span>
                            ))}</span>}
                          </span>
                          <Icon name="chevronDown" width={18} height={18} className="icon cc-chev" />
                        </button>
                        <span className="status-cell">{statusCell(r)}</span>
                      </div>
                      {isOpen && <div className="cc-body">
                        <div className="row" style={{ justifyContent: 'flex-end' }}>{removeX(r)}</div>
                        {picker(r)}
                        <span className="sub">{r.status === 'covered' ? t('hd.coversFor', { name: r.name }) + ' · ' : ''}{about(r)}</span>
                        {routesOf(r)}
                        {sharedNote(r)}
                        {actions(r)}
                      </div>}
                    </li>
                  );
                })}
                {draftOpen && <HovershipRecord day={day} dateLabel={dateLabel} layout="card" focus={adding} onCancel={() => setAdding(false)} />}
              </ul>
            </>
          )}
          {day.canEdit && !draftOpen && (
            <div className="list-add">
              <Button onClick={() => setAdding(true)}><Icon name="plus" width={18} height={18} />{t('td.addRecord')}</Button>
            </div>
          )}
        </Panel></div>
        <div className="stack today-aside">
          <Panel title={t('td.needsTitle')} id="needs">
            <div className="panel-body stack">
              {s.shared.length === 0 ? <p className="muted" style={{ margin: 0 }}>{t('td.noNeeds')}</p>
                : s.shared.map((x) => (
                  <div key={x.code} className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
                    <WarningDiamond size={22} />
                    <span>{t('hd.shared', { route: x.code, who: x.who.join(', ') })}</span>
                  </div>
                ))}
            </div>
          </Panel>
          <DayLog date={day.date} log={day.log} drivers={day.options.drivers} />
          <Panel title={t('td.changesTitle')} id="changes">
            <div className="panel-body">
              {day.changes.length === 0 ? <p className="muted" style={{ margin: 0 }}>{t('td.noChanges')}</p> : (
                <ol className="change-log">
                  {(allChanges ? day.changes : day.changes.slice(0, FEW_CHANGES)).map((c) => (
                    <li key={c.id}>
                      <span className="num muted">{time(c.at)}</span>
                      <span>
                        <strong>{c.driver}</strong> {t('td.routesSet', { routes: c.sortCodes.join(', ') || t('td.noSortCodes') })}
                        {c.user && <span className="sub">{t('td.by', { who: c.user, source: t(`audit.source.${c.source}` as MessageKey) })}</span>}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {day.changes.length > FEW_CHANGES && (
                <Button size="sm" data-past-ok onClick={() => setAllChanges((v) => !v)} aria-expanded={allChanges} style={{ marginTop: 12 }}>
                  {allChanges ? t('td.changesLess') : t('td.changesMore', { count: day.changes.length })}
                </Button>
              )}
            </div>
          </Panel>
        </div>
      </div>
      </PastDayGuard>
    </>
  );
}

/**
 * A new line on the list: who (someone in the portal, or a new name created on the spot) and their routes
 * today. Saving puts them on the Hovership list, then sets the routes (the first ones become their usual).
 */
function HovershipRecord({ day, dateLabel, layout, onCancel, focus }: { day: Day; dateLabel: string; layout: 'row' | 'card'; onCancel: () => void; focus?: boolean }) {
  const t = useT();
  const router = useRouter();
  const toast = useToast();
  const [who, setWho] = useState<{ driverId: string } | { newName: string } | null>(null);
  const [newPerson, newPersonDialog] = useNewPerson(day.options.contractors, { worksTforce: false, worksHovership: true });
  const [newName, setNewName] = useState('');
  const [routes, setRoutes] = useState<{ id: string; code: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Saves by itself as soon as the person is picked (or a new name typed); routes go on the saved line.
  useEffect(() => { if (who && !busy) void save(); }, [who]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    if (!who) return;
    setBusy(true);
    try {
      const res = await addHovershipDriver({ data: { ...who, date: day.date } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      if (routes.length) {
        const r = await saveHovershipRoutes({ data: { date: day.date, driverId: res.value.driverId, sortCodeIds: routes.map((x) => x.id) } });
        if (!r.ok) toast(t(`error.${r.code}` as MessageKey));
      }
      toast(t(res.value.created ? 'hd.addedNew' : 'hd.recordSaved', { name: res.value.name }));
      setWho(null); setRoutes([]); setError(null);
      onCancel(); // saved: the new line is now in the list, so the empty one closes
      await router.invalidate();
    } catch {
      setError(t('error.generic'));
    } finally {
      setBusy(false);
    }
  };
  const allCodes = [...day.options.sortCodes, ...routes.filter((r) => !day.options.sortCodes.some((o) => o.id === r.id))];
  const name = !who ? '' : 'newName' in who ? who.newName : day.options.others.find((o) => o.id === who.driverId)?.name ?? newName;
  const cells = [
    <span key="code" className="muted">{'newName' in (who ?? {}) ? t('hd.newPerson') : '—'}</span>,
    <PersonPicker key="who" value={who && 'driverId' in who ? `d:${who.driverId}` : ''} options={{ drivers: day.options.others, contractors: [] }}
      label={t('hd.whoNew', { date: dateLabel })} placeholder={who && 'newName' in who ? who.newName : t('td.whoDrives')} allowNone={false} emptyHint={t('hd.whoHint')}
      onPick={(v) => v.startsWith('d:') && setWho({ driverId: v.slice(2) })} onCreate={(n) => newPerson(n, (d) => { setNewName(d.name); setWho({ driverId: d.id }); })} />,
    <SortCodes key="routes" value={routes} options={allCodes} label={t('hd.routesOf', { name: name || '…', date: dateLabel })}
      onChange={(ids) => setRoutes(ids.map((id) => allCodes.find((c) => c.id === id)!).filter(Boolean))}
      onCreate={async (typed) => {
        const res = await createSortCodeFromDay({ data: { operation: day.operation.code, code: typed } });
        if (!res.ok) { toast(t(`error.${res.code}` as MessageKey)); return null; }
        setRoutes((rs) => [...rs, { id: res.value.id, code: res.value.code }]);
        return res.value.id;
      }} />,
  ];
  return <>{newPersonDialog}<NewRecord cells={layout === 'card' ? cells.slice(1) : [cells[1]!, cells[0]!, cells[2]!]} layout={layout} busy={busy} error={error} onCancel={onCancel} focus={focus} /></>;
}
