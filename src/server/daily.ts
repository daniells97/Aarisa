import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { auditLog, contractors, dayListSends, drivers, executionSortCodes, executionView, operations, routeExecutions, routes, sortCodes, users, workRecords } from '~/db/schema';
import { todayLA } from '~/domain/dates';
import { can } from '~/domain/permissions';
import { assertCan, type Actor } from './actor';
import { audit } from './audit';
import { RuleError } from './errors';
import { assertNotLocked, dayPayrollState, getOperationById, operationFor } from './ops';
import { payeeIdOf, payeeNamesById, routeDay, sortCodesTaken, writeRouteDay } from './executions';
import { contractorProfiles, createDriver, createRoute, driverProfiles, routeOwners, type DriverInput } from './people';
import { usualSortCodes } from './sort-codes';
import { dayListEmail, diffDayList, hasChanges, type DayListPerson } from './emails';
import { sendMail } from '~/integrations/mail';
import { isLocale } from '~/i18n';

// Today's drivers (spec 6.3): who drove each T-Force route each day. No money here.

export type PayeeInput = { driverId: string } | { contractorId: string } | null;
// 'off': the driver code didn't run that day (no one is paid, no exception if T-Force reports nothing).
export type DayStatus = 'proposed' | 'confirmed' | 'changed' | 'waiting' | 'no_driver' | 'off';

const samePayee = (a: { driverId: string | null; contractorId: string | null }, b: { driverId: string | null; contractorId: string | null }) =>
  a.driverId === b.driverId && a.contractorId === b.contractorId;

function payeeCols(p: PayeeInput) {
  return { driverId: p && 'driverId' in p ? p.driverId : null, contractorId: p && 'contractorId' in p ? p.contractorId : null };
}

/** Usual payee of a route: its owner if a contractor owns it that day, else its usual driver. */
function usualOf(r: typeof routes.$inferSelect, owner: string | null) {
  return owner ? { driverId: null, contractorId: owner } : { driverId: r.usualDriverId, contractorId: null };
}

async function ownerOn(tx: Tx, routeId: string, date: string) {
  return (await routeOwners(tx, date, [routeId])).get(routeId) ?? null;
}

export async function loadDay(tx: Tx, actor: Actor, date: string, operation?: string) {
  assertCan(actor, 'payroll.view');
  const op = await operationFor(tx, operation, 'daily_list');
  // Codes on the list, plus any taken off it ("No longer used") that still have someone saved this day:
  // that person is on the day's list, so they must show (and can be changed), never hidden.
  const keptForDay = (await tx.select({ routeId: executionView.routeId }).from(executionView).where(and(eq(executionView.operationId, op.id), eq(executionView.date, date),
    eq(executionView.kind, 'route'), isNotNull(executionView.routeId), or(isNotNull(executionView.payeeId), isNotNull(executionView.driverId)))))
    .map((x) => x.routeId!);
  const routeRows = await tx.select().from(routes).where(and(eq(routes.operationId, op.id),
    keptForDay.length ? or(eq(routes.active, true), inArray(routes.id, keptForDay)) : eq(routes.active, true))).orderBy(asc(routes.code));
  const assignments = (routeRows.length
    ? await tx.select().from(executionView).where(and(eq(executionView.operationId, op.id), eq(executionView.date, date), eq(executionView.kind, 'route'), inArray(executionView.routeId, routeRows.map((r) => r.id))))
    : []).map((a) => ({ ...a, routeId: a.routeId!, driverId: a.payeeDriverId, contractorId: a.payeeContractorId, drove: a.driverId }))
    // "Didn't run" with nobody kept: what the × used to leave behind. Same as not on the day's list.
    .filter((a) => !(a.status === 'off' && !a.driverId && !a.contractorId && !a.drove));
  const owners = await routeOwners(tx, date, routeRows.map((r) => r.id));
  // The sort codes (routes) each driver code ran that day.
  const ran = assignments.length ? await tx.select({ executionId: executionSortCodes.executionId, id: sortCodes.id, code: sortCodes.code })
    .from(executionSortCodes).innerJoin(sortCodes, eq(sortCodes.id, executionSortCodes.sortCodeId))
    .where(inArray(executionSortCodes.executionId, assignments.map((a) => a.id))).orderBy(asc(sortCodes.code)) : [];
  const usualRoutes = await usualSortCodes(tx, routeRows.map((r) => r.id));
  const routesSet = await sortCodesSetOn(tx, assignments.map((a) => a.id));
  const sortCodeOptions = await tx.select({ id: sortCodes.id, code: sortCodes.code }).from(sortCodes)
    .where(and(eq(sortCodes.operationId, op.id), eq(sortCodes.active, true))).orderBy(asc(sortCodes.code));
  const driverRows = await driverProfiles(tx, date);
  const contractorRows = (await contractorProfiles(tx)).filter((c) => c.active).map((c) => ({ id: c.id, name: c.name }));
  const dName = new Map(driverRows.map((d) => [d.id, d.fullName]));
  const cName = new Map(contractorRows.map((c) => [c.id, c.name]));
  const label = (p: { driverId: string | null; contractorId: string | null }) =>
    p.driverId ? dName.get(p.driverId) ?? '' : p.contractorId ? cName.get(p.contractorId) ?? '' : null;

  const codeRows = routeRows.map((r) => {
    const a = assignments.find((x) => x.routeId === r.id);
    const owner = owners.get(r.id) ?? null;
    const usual = usualOf(r, owner);
    // "Didn't run" keeps who it was (not paid: no payee), so the line still shows the person and their routes.
    // A day nobody has filled starts empty: the usual payee comes only with "Bring the usual drivers" (nothing appears by itself).
    const today = a ? (a.status === 'off' && a.drove ? { driverId: a.drove, contractorId: null } : { driverId: a.driverId, contractorId: a.contractorId }) : { driverId: null, contractorId: null };
    const status: DayStatus = a ? a.status : 'no_driver';
    return {
      routeId: r.id, code: r.code, contractorRoute: !!owner,
      usual: { ...usual, name: label(usual) },
      today: { ...today, name: label(today) },
      rawName: a?.rawName ?? null,
      // The day's routes once someone set them (or confirmed the day); before that, the usual ones as a suggestion.
      ...(!a ? { sortCodes: [], sortCodesSuggested: false }
        : routesSet.has(a.id)
        ? { sortCodes: ran.filter((x) => x.executionId === a.id).map(({ id, code }) => ({ id, code })), sortCodesSuggested: false }
        : { sortCodes: usualRoutes.get(r.id) ?? [], sortCodesSuggested: (usualRoutes.get(r.id) ?? []).length > 0 }),
      // Nothing saved for this code on this day: it isn't on the day's list (it can still be given to someone).
      saved: !!a,
      status,
      source: a?.source ?? null,
      assignmentId: a?.id ?? null,
      updatedAt: a?.updatedAt.toISOString() ?? null,
    };
  });
  // People confirmed for the day who don't have a driver code yet (the admin gives them one).
  const noCode = (await peopleWithoutCode(tx, op.id, date)).map((p) => ({
    executionId: p.id, driverId: p.payeeDriverId!, name: label({ driverId: p.payeeDriverId, contractorId: null }) ?? '',
    sortCodes: p.sortCodes, status: (p.status === 'changed' ? 'changed' : p.status === 'proposed' ? 'proposed' : p.status === 'off' ? 'off' : 'confirmed') as DayStatus, updatedAt: p.updatedAt.toISOString(),
  }));
  // Person first: the list reads by who works, then their driver code. Codes nobody drives go last.
  const empty = (r: typeof codeRows[number]) => !r.today.name || r.status === 'no_driver';
  const rows = codeRows.sort((a, b) => Number(empty(a)) - Number(empty(b))
    || (a.today.name ?? '').localeCompare(b.today.name ?? '') || a.code.localeCompare(b.code));

  // Today's change log: audit entries for this day's executions, newest first. Executions kept the ids of
  // the daily assignments they replaced, so older entries (logged as daily_assignments) still show.
  // Plus lines taken off the day since (a person without driver code, or a code taken off with the × or Undo):
  // their row is gone, their history isn't. Found by the day and contract written in their audit entries.
  const loose = (await tx.selectDistinct({ id: auditLog.recordId }).from(auditLog).where(and(eq(auditLog.tableName, 'route_executions'),
    sql`coalesce(${auditLog.after}->>'date', ${auditLog.before}->>'date') = ${date}`,
    sql`coalesce(${auditLog.after}->>'operationId', ${auditLog.before}->>'operationId') = ${op.id}`))).map((x) => x.id);
  const ids = [...new Set([...assignments.map((a) => a.id), ...loose])];
  const log = ids.length ? await tx.select({ log: auditLog, user: users.name }).from(auditLog).leftJoin(users, eq(users.id, auditLog.userId))
    .where(and(inArray(auditLog.tableName, ['route_executions', 'daily_assignments', 'execution_sort_codes']), inArray(auditLog.recordId, ids))).orderBy(desc(auditLog.at)).limit(50) : [];
  type Logged = { payeeId?: string | null; driverId?: string | null; contractorId?: string | null; rawName?: string | null };
  const logged = log.flatMap(({ log: l }) => [l.before, l.after] as (Logged | null)[]);
  const payeeName = await payeeNamesById(tx, [...new Set(logged.map((x) => x?.payeeId).filter((x): x is string => !!x))]);
  const nameOf = (x: Logged) => x.payeeId !== undefined ? (x.payeeId ? payeeName.get(x.payeeId) ?? '' : null)
    : label({ driverId: x.driverId ?? null, contractorId: x.contractorId ?? null });
  const routeOf = new Map(assignments.map((a) => [a.id, routeRows.find((r) => r.id === a.routeId)?.code ?? '']));
  const sortCodeName = new Map([...sortCodeOptions, ...ran].map((x) => [x.id, x.code]));
  // A record created only to hold routes (still the usual driver, not confirmed) isn't a change of driver.
  // Nor are the usual routes saved when the day is confirmed.
  // A person given a driver code leaves their row without code: the code's own entry says it, so that one is skipped.
  const shown = log.filter(({ log: l }) => !(l.tableName === 'route_executions' && l.action === 'delete' && (l.after as { movedTo?: string } | null)?.movedTo)
    && !(l.tableName === 'route_executions' && l.action === 'insert' && (l.after as { status?: string } | null)?.status === 'proposed')
    && !(l.tableName === 'execution_sort_codes' && l.action === 'insert'));
  const changes = shown.map(({ log: l, user }) => {
    const af = (l.after ?? {}) as Logged & { sortCodeIds?: string[] };
    // A line taken off the day has no row any more: its code comes from the logged entry.
    const loggedRoute = ((l.before ?? l.after) as { routeId?: string | null } | null)?.routeId;
    const base = { id: l.id, at: l.at.toISOString(), route: routeOf.get(l.recordId) ?? routeRows.find((r) => r.id === loggedRoute)?.code ?? '', action: l.action, source: l.source, user: user ?? null };
    // A change of the routes (sort codes) a driver ran, not of who drove.
    if (l.tableName === 'execution_sort_codes') return { ...base, from: null, to: null, sortCodes: (af.sortCodeIds ?? []).map((x) => sortCodeName.get(x) ?? '?'), off: false, left: false };
    // Someone taken off the day's list (with or without driver code).
    if (l.action === 'delete') return { ...base, from: l.before ? nameOf(l.before as Logged) : null, to: null, sortCodes: null, off: false, left: true };
    return { ...base, from: l.before ? nameOf(l.before as Logged) : null, to: nameOf(af) ?? af.rawName ?? null, sortCodes: null, off: (af as { status?: string }).status === 'off', left: false };
  });

  const count = (s: DayStatus | 'contractor') => codeRows.filter((r) => (s === 'contractor' ? r.contractorRoute && r.status !== 'no_driver' : !r.contractorRoute && r.status === s)).length;
  const first = await operationFor(tx, undefined, 'daily_list');
  // The client people are labelled with when they aren't on T-Force (the first client whose report names the driver).
  const [hovership] = await tx.select({ name: operations.name }).from(operations).where(eq(operations.driverSource, 'report_code')).orderBy(asc(operations.createdAt), asc(operations.code)).limit(1);
  const hovershipName = hovership?.name ?? null;
  // Driver codes taken off the list: picking one in a new record brings it back with its usual driver and routes.
  const offRows = await tx.select().from(routes).where(and(eq(routes.operationId, op.id), eq(routes.active, false))).orderBy(asc(routes.code));
  const offUsual = await usualSortCodes(tx, offRows.map((r) => r.id));
  const offList = offRows.map((r) => ({ code: r.code, usualDriverId: r.usualDriverId, usual: offUsual.get(r.id) ?? [] }));

  return {
    date,
    operation: { code: op.code, name: op.name, isDefault: op.code === first.code },
    canEdit: can(actor.role, 'drivers.confirm_today'),
    payroll: await dayPayrollState(tx, op, date),
    rows,
    noCode,
    summary: {
      routes: codeRows.length,
      people: rows.filter((r) => !empty(r)).length + noCode.length,
      noCode: noCode.length,
      confirmed: count('confirmed') + count('changed'),
      proposed: count('proposed'),
      // Confirmed on the usual payee: what "Mark as not confirmed" takes back.
      usualConfirmed: codeRows.filter((r) => r.status === 'confirmed' && samePayee(r.today, r.usual)).length,
      contractor: count('contractor'),
      waiting: count('waiting'),
      noDriver: codeRows.filter((r) => r.saved && r.status === 'no_driver').length,
      off: codeRows.filter((r) => r.status === 'off').length,
    },
    options: {
      // People on T-Force first (Drivers and rates → Platform); the rest can still be picked, labelled with their
      // platform, so nobody gets created twice. Picking one of them puts them on T-Force too.
      // Another client's list (METRICS…) has everyone in order, with only their company if they have one.
      drivers: (op.id === first.id ? [...driverRows.filter((d) => d.active && d.worksTforce), ...driverRows.filter((d) => d.active && !d.worksTforce)] : driverRows.filter((d) => d.active))
        .map((d) => ({ id: d.id, name: d.fullName, contractor: d.contractorId ? cName.get(d.contractorId) ?? null : d.worksTforce || op.id !== first.id ? null : hovershipName })),
      contractors: contractorRows,
      sortCodes: sortCodeOptions,
      // Driver codes taken off the list: typing one in a new record brings it back with its history.
      offList,
      // Every driver code of the contract, on the list or not, for giving someone a code (one off the list comes back).
      codes: [...routeRows.map((r) => ({ id: r.id, code: r.code })), ...offRows.filter((o) => !routeRows.some((r) => r.id === o.id)).map((r) => ({ id: r.id, code: r.code }))]
        .sort((a, b) => a.code.localeCompare(b.code)),
    },
    changes,
    // One driver put on two or more driver codes the same day: allowed (it happens), but worth a second look.
    // Someone who is the usual driver of two codes isn't flagged until a change puts them on another one.
    doubles: [...rows.filter((r) => r.today.driverId && !r.contractorRoute && (r.status === 'confirmed' || r.status === 'changed' || r.status === 'proposed'))
      .reduce((m, r) => m.set(r.today.driverId!, [...(m.get(r.today.driverId!) ?? []), r]), new Map<string, typeof rows>())]
      .filter(([, rs]) => rs.length > 1 && rs.some((r) => r.status === 'changed')).map(([, rs]) => ({ name: rs[0]!.today.name ?? '', codes: rs.map((r) => r.code) })),
    // The last "Confirm and send list" of this day: who, when, and whether the list changed since.
    sent: await lastSend(tx, op.id, date, tforceListPeople({ noCode, rows })),
    // "Copy the previous day": the last day with a list, and how many of its lines aren't on this day yet.
    previous: await (async () => {
      const prev = await previousListDay(tx, op.id, date);
      if (!prev) return null;
      const onDay = new Set([...rows.filter((r) => r.saved && r.today.driverId).map((r) => r.today.driverId!), ...noCode.map((p) => p.driverId)]);
      const saved = new Set(rows.filter((r) => r.saved).map((r) => r.routeId));
      const lines = await tx.select().from(executionView).where(and(eq(executionView.operationId, op.id), eq(executionView.date, prev), eq(executionView.kind, 'route')));
      const missing = lines.filter((l) => {
        const who = l.status === 'off' ? l.driverId : l.payeeDriverId;
        if (!who && !l.payeeContractorId) return false;
        return !(who && onDay.has(who)) && !(l.routeId && saved.has(l.routeId));
      }).length;
      return { date: prev, missing };
    })(),
    // For the Send dialog: who will get it (only for people who can send it).
    recipients: can(actor.role, 'drivers.confirm_today') ? await listRecipients(tx) : [],
  };
}

/** Who gets the day's list by email (Team access: "Gets the confirmed list of the day"), for the Send dialog. */
export async function listRecipients(tx: Tx) {
  return tx.select({ name: users.name, email: users.email }).from(users).where(and(eq(users.active, true), eq(users.receivesDayList, true))).orderBy(asc(users.name));
}

export async function lastSend(tx: Tx, operationId: string, date: string, now?: DayListPerson[]) {
  const [row] = await tx.select({ at: dayListSends.sentAt, by: users.name, recipients: dayListSends.recipients, snapshot: dayListSends.snapshot }).from(dayListSends)
    .leftJoin(users, eq(users.id, dayListSends.sentBy))
    .where(and(eq(dayListSends.operationId, operationId), eq(dayListSends.date, date))).orderBy(desc(dayListSends.sentAt)).limit(1);
  return row ? {
    at: row.at.toISOString(), by: row.by ?? null, recipients: row.recipients,
    changed: !!now && hasChanges(diffDayList((row.snapshot as DayListPerson[] | null) ?? [], now)),
  } : null;
}

async function writeAssignment(tx: Tx, actor: Actor, date: string, routeId: string, values: {
  driverId: string | null; contractorId: string | null; rawName?: string | null; status: DayStatus;
}, action: 'insert' | 'update' | 'undo' = 'update') {
  const [route] = await tx.select().from(routes).where(eq(routes.id, routeId));
  if (!route) throw new RuleError('not_found');
  const op = await getOperationById(tx, route.operationId);
  if (op.driverSource !== 'daily_list') throw new RuleError('not_found');
  await assertNotLocked(tx, op, date);
  if (values.driverId) {
    const [d] = await tx.select({ id: drivers.id }).from(drivers).where(eq(drivers.id, values.driverId));
    if (!d) throw new RuleError('not_found');
  }
  if (values.contractorId) {
    const [c] = await tx.select({ id: contractors.id }).from(contractors).where(eq(contractors.id, values.contractorId));
    if (!c) throw new RuleError('not_found');
  }
  const source = actor.source === 'whatsapp' ? 'whatsapp' as const : actor.source === 'system' ? 'system' as const : 'manual' as const;
  const view = await routeDay(tx, op.id, date, routeId);
  // Someone on the day without a driver code who is now put on a code: one line for them, not two.
  // Their routes come along when the code has none set yet.
  let carried: string[] = [];
  if (values.driverId && (values.status === 'confirmed' || values.status === 'changed')) {
    const [loose] = await tx.select().from(routeExecutions).where(and(eq(routeExecutions.operationId, op.id), eq(routeExecutions.date, date),
      eq(routeExecutions.kind, 'route'), isNull(routeExecutions.routeId), eq(routeExecutions.driverId, values.driverId)));
    if (loose) {
      carried = (await tx.select().from(executionSortCodes).where(eq(executionSortCodes.executionId, loose.id))).map((x) => x.sortCodeId);
      await dropPersonRow(tx, actor, loose, routeId);
    }
  }
  const { before, after } = await writeRouteDay(tx, {
    operationId: op.id, date, routeId, payee: { driverId: values.driverId, contractorId: values.contractorId }, rawName: values.rawName ?? null,
    status: values.status, source, userId: actor.userId,
  });
  await audit(tx, { table: 'route_executions', recordId: after.id, action: before ? action : 'insert', before, after, userId: actor.userId, source: actor.source });
  if (carried.length && !(await sortCodesSetOn(tx, [after.id])).size) await replaceSortCodes(tx, actor, op.id, after.id, carried, false);
  if (values.status === 'confirmed' || values.status === 'changed') await keepUsualSortCodes(tx, actor, after.id, routeId);
  // Callers undo to the previous driver or contractor, so hand back that shape.
  const previous = view ? { driverId: view.payeeDriverId, contractorId: view.payeeContractorId, rawName: view.rawName, status: view.status } : null;
  return { before: previous, after };
}

/**
 * "Didn't run today": the driver code stays on the list, but this day nobody drove it, so T-Force reporting
 * nothing for it is expected (no exception). Its routes that day are cleared. Undo with undoAssignment.
 */
export async function markOffToday(tx: Tx, actor: Actor, input: { date: string; routeId: string }) {
  assertCan(actor, 'drivers.confirm_today');
  // Who was going to drive it, kept for the history ("Adolfo Mora — didn't run"). Nobody is paid: the payee is empty.
  const [route] = await tx.select().from(routes).where(eq(routes.id, input.routeId));
  if (!route) throw new RuleError('not_found');
  const here = await onCode(tx, route.operationId, input.date, route);
  const { before, after } = await writeAssignment(tx, actor, input.date, input.routeId, { driverId: null, contractorId: null, rawName: null, status: 'off' });
  if (here.payee?.driverId) await tx.update(routeExecutions).set({ driverId: here.payee.driverId }).where(eq(routeExecutions.id, after.id));
  // Their routes stay on the line (what they were going to run); someone else can still take them that day.
  return { assignmentId: after.id, previous: before };
}

/** Sets who drove a route on a day. Same as the usual payee → confirmed; different → changed; nobody → no driver. */
export async function setAssignment(tx: Tx, actor: Actor, input: { date: string; routeId: string; payee: PayeeInput }) {
  assertCan(actor, 'drivers.confirm_today');
  return assignRoute(tx, actor, input);
}

/**
 * Same as setAssignment without its permission check, for callers that already checked a
 * permission that covers it (resolving a weekly-check exception needs exceptions.clear).
 */
export async function assignRoute(tx: Tx, actor: Actor, input: { date: string; routeId: string; payee: PayeeInput }, opts: { moving?: boolean } = {}) {
  const [route] = await tx.select().from(routes).where(eq(routes.id, input.routeId));
  if (!route) throw new RuleError('not_found');
  const cols = payeeCols(input.payee);
  // A person is on one line a day (contractors can hold several codes).
  const usual = usualOf(route, await ownerOn(tx, route.id, input.date));
  // Confirming the usual driver on their own code is never a second line, even if they are the usual of another code too.
  if (cols.driverId && !opts.moving && !samePayee(cols, usual)) {
    await assertNotOnList(tx, route.operationId, input.date, cols.driverId, { exceptRouteId: route.id, allowWithoutCode: true });
  }
  if (cols.driverId) await putOnTforce(tx, actor, cols.driverId, route.operationId);
  const status: DayStatus = !cols.driverId && !cols.contractorId ? 'no_driver' : samePayee(cols, usual) ? 'confirmed' : 'changed';
  const { before, after } = await writeAssignment(tx, actor, input.date, input.routeId, { ...cols, status });
  return { assignmentId: after.id, previous: before ? { driverId: before.driverId, contractorId: before.contractorId, rawName: before.rawName, status: before.status } : null };
}

/** Undo from the toast: writes the previous values back as a new change (history is never deleted). */
export async function undoAssignment(tx: Tx, actor: Actor, input: {
  date: string; routeId: string; previous: { driverId: string | null; contractorId: string | null; rawName: string | null; status: DayStatus } | null;
}) {
  assertCan(actor, 'drivers.confirm_today');
  const [route] = await tx.select().from(routes).where(eq(routes.id, input.routeId));
  if (!route) throw new RuleError('not_found');
  if (input.previous) return void await writeAssignment(tx, actor, input.date, input.routeId, input.previous, 'undo');
  // Nothing was saved before: the code goes back off the day's list (empty again), unless the report already has work on it.
  const op = await getOperationById(tx, route.operationId);
  await assertNotLocked(tx, op, input.date);
  const [row] = await tx.select().from(routeExecutions).where(and(eq(routeExecutions.operationId, op.id), eq(routeExecutions.date, input.date),
    eq(routeExecutions.kind, 'route'), eq(routeExecutions.routeId, route.id)));
  if (!row) return;
  const [work] = await tx.select({ id: workRecords.id }).from(workRecords).where(eq(workRecords.executionId, row.id)).limit(1);
  if (work) return void await writeAssignment(tx, actor, input.date, input.routeId, { driverId: null, contractorId: null, rawName: null, status: 'no_driver' }, 'undo');
  await dropPersonRow(tx, actor, row);
}

/** "All good": confirms every route still on its proposed usual payee. */
export async function confirmUsual(tx: Tx, actor: Actor, date: string, operation?: string) {
  assertCan(actor, 'drivers.confirm_today');
  const day = await loadDay(tx, actor, date, operation);
  let n = 0;
  for (const r of day.rows) {
    if (r.status !== 'proposed') continue;
    await writeAssignment(tx, actor, date, r.routeId, { driverId: r.today.driverId, contractorId: r.today.contractorId, status: samePayee(r.today, r.usual) ? 'confirmed' : 'changed' });
    n++;
  }
  // People without driver code someone left "to confirm".
  for (const p of day.noCode) {
    if (p.status !== 'proposed') continue;
    await setPersonStatus(tx, actor, { executionId: p.executionId, status: 'confirmed' });
    n++;
  }
  return n;
}

/** The last day before `date` with someone on the T-Force list (what "Copy the previous day" copies). */
async function previousListDay(tx: Tx, operationId: string, date: string) {
  const [row] = await tx.select({ date: routeExecutions.date }).from(routeExecutions)
    .where(and(eq(routeExecutions.operationId, operationId), sql`${routeExecutions.date} < ${date}`, eq(routeExecutions.kind, 'route'),
      or(isNotNull(routeExecutions.payeeId), isNotNull(routeExecutions.driverId))))
    .groupBy(routeExecutions.date).orderBy(desc(routeExecutions.date)).limit(1);
  return row?.date ?? null;
}

/**
 * "Copy the previous day": the last day's list comes in as it was (person, driver code, routes), every line to
 * confirm. Someone already on this day keeps their line, a code already saved here stays, and a route someone here
 * already runs stays with them.
 */
export async function copyPreviousDay(tx: Tx, actor: Actor, date: string, operation?: string) {
  assertCan(actor, 'drivers.confirm_today');
  const op = await operationFor(tx, operation, 'daily_list');
  await assertNotLocked(tx, op, date);
  const prev = await previousListDay(tx, op.id, date);
  if (!prev) return 0;
  const from = await loadDay(tx, actor, prev, op.code);
  const here = await loadDay(tx, actor, date, op.code);
  const onDay = new Set([...here.rows.filter((r) => r.saved && r.today.driverId).map((r) => r.today.driverId!), ...here.noCode.map((p) => p.driverId)]);
  const savedCodes = new Set(here.rows.filter((r) => r.saved).map((r) => r.routeId));
  const free = async (ids: string[], exceptId?: string) => { const taken = await sortCodesTaken(tx, op.id, date, ids, exceptId); return ids.filter((x) => !taken.includes(x)); };
  let n = 0;
  for (const r of from.rows) {
    if (!r.saved || (!r.today.driverId && !r.today.contractorId) || savedCodes.has(r.routeId)) continue;
    if (r.today.driverId && onDay.has(r.today.driverId)) continue;
    const { after } = await writeAssignment(tx, actor, date, r.routeId, { driverId: r.today.driverId, contractorId: r.today.contractorId, status: 'proposed' }, 'insert');
    if (r.sortCodes.length && !r.sortCodesSuggested) {
      const ids = await free(r.sortCodes.map((x) => x.id), after.id);
      if (ids.length) await setSortCodes(tx, actor, { date, routeId: r.routeId, sortCodeIds: ids });
    }
    if (r.today.driverId) onDay.add(r.today.driverId);
    n++;
  }
  for (const p of from.noCode) {
    if (onDay.has(p.driverId)) continue;
    const id = await addPersonToday(tx, actor, { date, driverId: p.driverId, operation: op.code });
    await setPersonStatus(tx, actor, { executionId: id, status: 'proposed' });
    const ids = await free(p.sortCodes.map((x) => x.id), id);
    if (ids.length) await setPersonSortCodes(tx, actor, { executionId: id, sortCodeIds: ids });
    onDay.add(p.driverId);
    n++;
  }
  return n;
}

export type RowStatus = 'confirmed' | 'proposed' | 'off';

/**
 * The status chosen on a row of Daily operations (T-Force): Confirmed, To confirm, or Didn't run today.
 * Confirmed/To confirm keep who is on the code (the usual one when nobody is saved); "didn't run" clears it.
 * Returns what Undo needs.
 */
export async function setRouteStatus(tx: Tx, actor: Actor, input: { date: string; routeId: string; status: RowStatus }) {
  assertCan(actor, 'drivers.confirm_today');
  if (input.status === 'off') return markOffToday(tx, actor, input);
  const [route] = await tx.select().from(routes).where(eq(routes.id, input.routeId));
  if (!route) throw new RuleError('not_found');
  const op = await getOperationById(tx, route.operationId);
  const here = await onCode(tx, op.id, input.date, route);
  // Back from "didn't run": the usual payee again.
  const payee = here.payee ?? (() => { const u = usualOf(route, null); return u.driverId ? u : null; })();
  const owner = await ownerOn(tx, route.id, input.date);
  const p = payee ?? (owner ? { driverId: null, contractorId: owner } : null);
  if (!p) throw new RuleError('no_person');
  if (input.status === 'confirmed') {
    // Confirming who is already there: no change of person, so no "already on the list" check.
    const usual = usualOf(route, owner);
    const status: DayStatus = (p.driverId ?? null) === usual.driverId && (p.contractorId ?? null) === usual.contractorId ? 'confirmed' : 'changed';
    const { before, after } = await writeAssignment(tx, actor, input.date, route.id, { driverId: p.driverId, contractorId: p.contractorId, status });
    return { assignmentId: after.id, previous: before };
  }
  const { before, after } = await writeAssignment(tx, actor, input.date, route.id, { driverId: p.driverId, contractorId: p.contractorId, status: 'proposed' });
  return { assignmentId: after.id, previous: before };
}

/** The same for someone without driver code: Confirmed / To confirm / Didn't run (the line stays, in red, with their routes). */
export async function setPersonStatus(tx: Tx, actor: Actor, input: { executionId: string; status: 'confirmed' | 'proposed' | 'off' }) {
  assertCan(actor, 'drivers.confirm_today');
  const row = await personRow(tx, input.executionId);
  await assertNotLocked(tx, await getOperationById(tx, row.operationId), row.date);
  const confirmed = input.status === 'confirmed';
  if (row.status === input.status) return row.status;
  const [after] = await tx.update(routeExecutions).set({
    status: input.status, confirmedBy: confirmed ? actor.userId : null, confirmedAt: confirmed ? new Date() : null, updatedAt: new Date(),
  }).where(eq(routeExecutions.id, row.id)).returning();
  await audit(tx, { table: 'route_executions', recordId: row.id, action: 'update', before: row, after, userId: actor.userId, source: actor.source });
  return row.status;
}

/**
 * Takes back "Confirm usual drivers": routes confirmed on their usual payee go back to proposed. Routes
 * someone changed, left without a driver or is waiting on keep their state; each row is audited as an undo.
 */
export async function unconfirmUsual(tx: Tx, actor: Actor, date: string, operation?: string) {
  assertCan(actor, 'drivers.confirm_today');
  const day = await loadDay(tx, actor, date, operation);
  let n = 0;
  for (const r of day.rows) {
    if (r.status !== 'confirmed' || !samePayee(r.today, r.usual)) continue;
    await writeAssignment(tx, actor, date, r.routeId, { driverId: r.usual.driverId, contractorId: r.usual.contractorId, status: 'proposed' }, 'undo');
    n++;
  }
  return n;
}

/**
 * A new person from Daily operations, with the same form as Drivers and rates (name, phone, email, address,
 * license, emergency contact…). Fully set up, so it isn't marked "Finish setup".
 */
export async function addDriverFromToday(tx: Tx, actor: Actor, input: DriverInput) {
  assertCan(actor, 'drivers.confirm_today');
  return createDriver(tx, actor, { ...input, setupComplete: true }, todayLA());
}

/** A name nobody recognised ("the new guy from Puma"): add the person under a contractor and assign them. */
export async function addDriverForRoute(tx: Tx, actor: Actor, input: { date: string; routeId: string; fullName: string; contractorId: string | null }) {
  assertCan(actor, 'drivers.confirm_today');
  const d = await createQuickDriver(tx, actor, input.fullName, input.contractorId);
  await setAssignment(tx, actor, { date: input.date, routeId: input.routeId, payee: { driverId: d.id } });
  return d;
}

/**
 * A driver typed in Today's drivers who isn't on the list yet. Marked "Finish setup" so the owner adds
 * phone, codes and aliases later. Refuses a name that already exists, so the list doesn't get duplicates.
 */
async function createQuickDriver(tx: Tx, actor: Actor, fullName: string, contractorId: string | null) {
  return createDriver(tx, actor, { fullName, contractorId, hovershipCode: null, phone: null, aliases: [], active: true, setupComplete: false }, todayLA());
}

export type NewRoutePayee = { driverId: string } | { contractorId: string } | { newDriverName: string };

/**
 * A route that isn't on the list yet (spec 6.3, decision of Oct 9, 2026). The person who drives it becomes
 * its usual driver; a contractor makes it a contractor route. It is assigned and confirmed for the day.
 */
export async function addRoute(tx: Tx, actor: Actor, input: { date: string; code: string; payee: NewRoutePayee; operation?: string }) {
  assertCan(actor, 'drivers.confirm_today');
  const code = input.code.trim().toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9-]{2,12}$/.test(code)) throw new RuleError('route_code_invalid');
  const op = await operationFor(tx, input.operation, 'daily_list');
  await assertNotLocked(tx, op, input.date);
  const [clash] = await tx.select().from(routes).where(and(eq(routes.operationId, op.id), eq(routes.code, code)));
  if (clash?.active) throw new RuleError('route_exists');

  if ('driverId' in input.payee) await assertNotOnList(tx, op.id, input.date, input.payee.driverId, { exceptRouteId: clash?.id, allowWithoutCode: true });
  let payee: { driverId: string } | { contractorId: string };
  if ('newDriverName' in input.payee) payee = { driverId: (await createQuickDriver(tx, actor, input.payee.newDriverName, null)).id };
  else payee = input.payee;
  const cols = payeeCols(payee);
  if (cols.driverId && !(await tx.select({ id: drivers.id }).from(drivers).where(eq(drivers.id, cols.driverId))).length) throw new RuleError('not_found');
  if (cols.driverId) await putOnTforce(tx, actor, cols.driverId, op.id);
  if (cols.contractorId && !(await tx.select({ id: contractors.id }).from(contractors).where(eq(contractors.id, cols.contractorId))).length) throw new RuleError('not_found');

  // A driver code taken off the list earlier comes back with its history; the person becomes its usual driver.
  const route = clash ? await reactivate(tx, actor, clash, cols.driverId) : await createRoute(tx, actor, { operationId: op.id, code, contractorId: cols.contractorId, usualDriverId: cols.driverId });
  await writeAssignment(tx, actor, input.date, route.id, { ...cols, status: 'confirmed' });
  return route;
}

/**
 * Someone given a T-Force driver code works on T-Force from now on (Drivers and rates → Platform). The flag is
 * T-Force's own: a client added later (METRICS…) doesn't mark them as T-Force people (Dec 3 2026).
 */
async function putOnTforce(tx: Tx, actor: Actor, driverId: string, operationId: string) {
  if ((await operationFor(tx, undefined, 'daily_list')).id !== operationId) return;
  const [before] = await tx.select().from(drivers).where(eq(drivers.id, driverId));
  if (!before || before.worksTforce) return;
  const [after] = await tx.update(drivers).set({ worksTforce: true }).where(eq(drivers.id, driverId)).returning();
  await audit(tx, { table: 'drivers', recordId: driverId, action: 'update', before, after, userId: actor.userId, source: actor.source });
}

async function reactivate(tx: Tx, actor: Actor, before: typeof routes.$inferSelect, usualDriverId: string | null) {
  const [after] = await tx.update(routes).set({ active: true, ...(usualDriverId ? { usualDriverId } : {}) }).where(eq(routes.id, before.id)).returning();
  await audit(tx, { table: 'routes', recordId: before.id, action: 'update', before, after, userId: actor.userId, source: actor.source });
  return after!;
}

/**
 * Takes a driver code off Today's drivers from now on (it can be added back with "Add driver", or undone).
 * Days already worked keep it; that day's assignment, if any, is left as it was.
 */
export async function setRouteOnList(tx: Tx, actor: Actor, input: { routeId: string; active: boolean }) {
  assertCan(actor, 'drivers.confirm_today');
  const [before] = await tx.select().from(routes).where(eq(routes.id, input.routeId));
  if (!before) throw new RuleError('not_found');
  if (before.active === input.active) return before;
  const [after] = await tx.update(routes).set({ active: input.active }).where(eq(routes.id, before.id)).returning();
  await audit(tx, { table: 'routes', recordId: before.id, action: 'update', before, after, userId: actor.userId, source: actor.source });
  return after!;
}

/** Assigns someone typed in the driver picker who isn't on the list: creates them, then assigns. */
export async function assignNewDriver(tx: Tx, actor: Actor, input: { date: string; routeId: string; fullName: string }) {
  assertCan(actor, 'drivers.confirm_today');
  const d = await createQuickDriver(tx, actor, input.fullName, null);
  const res = await setAssignment(tx, actor, { date: input.date, routeId: input.routeId, payee: { driverId: d.id } });
  return { driver: d, ...res };
}

/** Records an unrecognised name on a route (from the daily list or WhatsApp), leaving it without a driver. */
export async function setUnknownName(tx: Tx, actor: Actor, input: { date: string; routeId: string; rawName: string }) {
  assertCan(actor, 'drivers.confirm_today');
  await writeAssignment(tx, actor, input.date, input.routeId, { driverId: null, contractorId: null, rawName: input.rawName, status: 'no_driver' });
}

/**
 * The sort codes (routes) a driver code ran on a day, replacing what was there ("add another" adds one,
 * the chip's × takes one off). A day without a record yet gets one with its usual driver, still proposed.
 */
export async function setSortCodes(tx: Tx, actor: Actor, input: { date: string; routeId: string; sortCodeIds: string[] }) {
  assertCan(actor, 'drivers.confirm_today');
  const [route] = await tx.select().from(routes).where(eq(routes.id, input.routeId));
  if (!route) throw new RuleError('not_found');
  const op = await getOperationById(tx, route.operationId);
  await assertNotLocked(tx, op, input.date);
  const wanted = [...new Set(input.sortCodeIds)];
  if (wanted.length) {
    const known = await tx.select({ id: sortCodes.id }).from(sortCodes).where(and(eq(sortCodes.operationId, op.id), inArray(sortCodes.id, wanted)));
    if (known.length !== wanted.length) throw new RuleError('not_found');
  }
  let view = await routeDay(tx, op.id, input.date, route.id);
  if (!view) {
    const usual = usualOf(route, await ownerOn(tx, route.id, input.date));
    await writeAssignment(tx, actor, input.date, route.id, { ...usual, status: usual.driverId || usual.contractorId ? 'proposed' : 'no_driver' }, 'insert');
    view = (await routeDay(tx, op.id, input.date, route.id))!;
  }
  if ((await sortCodesTaken(tx, op.id, input.date, wanted, view.id)).length) throw new RuleError('route_taken');
  const before = (await tx.select({ id: executionSortCodes.sortCodeId }).from(executionSortCodes).where(eq(executionSortCodes.executionId, view.id))).map((x) => x.id);
  const gone = before.filter((x) => !wanted.includes(x));
  const added = wanted.filter((x) => !before.includes(x));
  // Taking off a suggested route changes nothing saved, but it still counts as set: the suggestion goes away.
  if (!gone.length && !added.length && (await sortCodesSetOn(tx, [view.id])).size) return before;
  if (gone.length) await tx.delete(executionSortCodes).where(and(eq(executionSortCodes.executionId, view.id), inArray(executionSortCodes.sortCodeId, gone)));
  if (added.length) await tx.insert(executionSortCodes).values(added.map((sortCodeId) => ({ executionId: view.id, sortCodeId, createdBy: actor.userId })));
  await audit(tx, { table: 'execution_sort_codes', recordId: view.id, action: 'update', before: { sortCodeIds: before }, after: { sortCodeIds: wanted }, userId: actor.userId, source: actor.source });
  return wanted;
}

/** Executions whose routes someone set (or that were saved on confirming), so they no longer show the suggestion. */
async function sortCodesSetOn(tx: Tx, executionIds: string[]) {
  if (!executionIds.length) return new Set<string>();
  const rows = await tx.selectDistinct({ id: auditLog.recordId }).from(auditLog)
    .where(and(eq(auditLog.tableName, 'execution_sort_codes'), inArray(auditLog.recordId, executionIds)));
  return new Set(rows.map((r) => r.id));
}

/** Confirming a day saves the driver code's usual routes on it, unless someone already set its routes. */
async function keepUsualSortCodes(tx: Tx, actor: Actor, executionId: string, routeId: string) {
  if ((await sortCodesSetOn(tx, [executionId])).size) return;
  const all = (await usualSortCodes(tx, [routeId])).get(routeId) ?? [];
  // A usual route someone else already runs today stays with them.
  const [ex] = await tx.select({ op: routeExecutions.operationId, date: routeExecutions.date }).from(routeExecutions).where(eq(routeExecutions.id, executionId));
  const taken = ex ? await sortCodesTaken(tx, ex.op, ex.date, all.map((u) => u.id), executionId) : [];
  const usual = all.filter((u) => !taken.includes(u.id));
  if (!usual.length) return;
  await tx.insert(executionSortCodes).values(usual.map((u) => ({ executionId, sortCodeId: u.id, createdBy: actor.userId }))).onConflictDoNothing();
  await audit(tx, { table: 'execution_sort_codes', recordId: executionId, action: 'insert', after: { sortCodeIds: usual.map((u) => u.id) }, userId: actor.userId, source: actor.source });
}

// ---------- person first (Nov 2026): the operator confirms who works; the admin sets each one's driver code ----------
// A person who works today but has no driver code yet is a route execution without a route. The weekly check
// matches T-Force's report by code, so such a row is never paid by itself: pieces T-Force reports on the code they
// really drove show as "no driver" until someone gives them that code, which keeps payroll blocked meanwhile.

/** People on the day's list without a driver code yet, with the routes set for them. */
async function peopleWithoutCode(tx: Tx, operationId: string, date: string) {
  const rows = await tx.select().from(executionView).where(and(eq(executionView.operationId, operationId), eq(executionView.date, date),
    eq(executionView.kind, 'route'), isNull(executionView.routeId)));
  const ran = rows.length ? await tx.select({ executionId: executionSortCodes.executionId, id: sortCodes.id, code: sortCodes.code })
    .from(executionSortCodes).innerJoin(sortCodes, eq(sortCodes.id, executionSortCodes.sortCodeId))
    .where(inArray(executionSortCodes.executionId, rows.map((r) => r.id))).orderBy(asc(sortCodes.code)) : [];
  return rows.map((r) => ({ ...r, sortCodes: ran.filter((x) => x.executionId === r.id).map(({ id, code }) => ({ id, code })) }));
}

/** Who is on a driver code today: the saved person, or the usual one while the day is only proposed. */
async function onCode(tx: Tx, opId: string, date: string, route: typeof routes.$inferSelect) {
  const view = await routeDay(tx, opId, date, route.id);
  if (view) {
    const p = view.status === 'off' && view.driverId ? { driverId: view.driverId, contractorId: null } : { driverId: view.payeeDriverId, contractorId: view.payeeContractorId };
    return { view, payee: p.driverId || p.contractorId ? p : null, confirmed: view.status === 'confirmed' || view.status === 'changed' };
  }
  // Nothing saved: nobody is on it that day (the usual driver only comes with "Bring the usual drivers").
  return { view: null, payee: null, confirmed: false };
}

/**
 * One line per person per day. `exceptRouteId`: the code being set (it doesn't count against itself);
 * `allowWithoutCode`: their line without driver code is fine (it merges into the code).
 */
async function assertNotOnList(tx: Tx, opId: string, date: string, driverId: string, opts: { exceptRouteId?: string; allowWithoutCode?: boolean; savedOnly?: boolean } = {}) {
  const day = (await tx.select().from(executionView).where(and(eq(executionView.operationId, opId), eq(executionView.date, date), eq(executionView.kind, 'route'),
    eq(executionView.payeeDriverId, driverId))))
    .filter((d) => d.routeId !== (opts.exceptRouteId ?? '') && !(opts.allowWithoutCode && !d.routeId));
  // Only saved lines count: a usual driver code with nothing saved that day doesn't hold anyone.
  if (day.some((d) => d.status !== 'off' && d.status !== 'no_driver')) throw new RuleError('already_on_list');
}

async function writePersonDay(tx: Tx, actor: Actor, opId: string, date: string, driverId: string) {
  const payeeId = await payeeIdOf(tx, { driverId, contractorId: null });
  const [row] = await tx.insert(routeExecutions).values({
    operationId: opId, date, kind: 'route', payeeId, driverId, status: 'confirmed', source: actor.source === 'whatsapp' ? 'whatsapp' : 'manual',
    confirmedBy: actor.userId, confirmedAt: new Date(),
  }).returning();
  await audit(tx, { table: 'route_executions', recordId: row!.id, action: 'insert', after: row, userId: actor.userId, source: actor.source });
  return row!;
}

async function personRow(tx: Tx, executionId: string) {
  const [row] = await tx.select().from(routeExecutions).where(and(eq(routeExecutions.id, executionId), isNull(routeExecutions.routeId), eq(routeExecutions.kind, 'route')));
  if (!row) throw new RuleError('not_found');
  return row;
}

/** Deletes a person-without-code row. `movedTo`: the driver code they were given (not "off the list"). */
async function dropPersonRow(tx: Tx, actor: Actor, row: typeof routeExecutions.$inferSelect, movedTo?: string) {
  const had = await tx.select().from(executionSortCodes).where(eq(executionSortCodes.executionId, row.id));
  if (had.length) {
    await tx.delete(executionSortCodes).where(eq(executionSortCodes.executionId, row.id));
    await audit(tx, { table: 'execution_sort_codes', recordId: row.id, action: 'update', before: { sortCodeIds: had.map((h) => h.sortCodeId) }, after: { sortCodeIds: [] }, userId: actor.userId, source: actor.source });
  }
  await tx.delete(routeExecutions).where(eq(routeExecutions.id, row.id));
  await audit(tx, { table: 'route_executions', recordId: row.id, action: 'delete', before: row, after: movedTo ? { movedTo, date: row.date, operationId: row.operationId, routeId: null } : null, userId: actor.userId, source: actor.source });
}

/** Puts someone on today's list before they have a driver code (the admin sets it later). */
export async function addPersonToday(tx: Tx, actor: Actor, input: { date: string; driverId: string; operation?: string }) {
  assertCan(actor, 'drivers.confirm_today');
  const op = await operationFor(tx, input.operation, 'daily_list');
  await assertNotLocked(tx, op, input.date);
  await assertNotOnList(tx, op.id, input.date, input.driverId);
  await putOnTforce(tx, actor, input.driverId, op.id);
  return (await writePersonDay(tx, actor, op.id, input.date, input.driverId)).id;
}

/** Changes who a row without driver code is (picked the wrong person). */
export async function setPersonToday(tx: Tx, actor: Actor, input: { executionId: string; driverId: string }) {
  assertCan(actor, 'drivers.confirm_today');
  const row = await personRow(tx, input.executionId);
  const op = await getOperationById(tx, row.operationId);
  await assertNotLocked(tx, op, row.date);
  if (row.driverId === input.driverId) return row.id;
  await assertNotOnList(tx, op.id, row.date, input.driverId);
  await putOnTforce(tx, actor, input.driverId, op.id);
  const payeeId = await payeeIdOf(tx, { driverId: input.driverId, contractorId: null });
  const [after] = await tx.update(routeExecutions).set({ payeeId, driverId: input.driverId, status: 'changed', updatedAt: new Date() }).where(eq(routeExecutions.id, row.id)).returning();
  await audit(tx, { table: 'route_executions', recordId: row.id, action: 'update', before: row, after, userId: actor.userId, source: actor.source });
  return row.id;
}

/**
 * The × on a line with a driver code: takes it off that day's list and nothing else (the code stays on the list for
 * every other day; taking a code off for good is in Drivers and rates). The history keeps it (audited delete).
 * Returns what was there, for Undo (restoreRouteRow).
 */
export async function removeRouteRow(tx: Tx, actor: Actor, input: { date: string; routeId: string }) {
  assertCan(actor, 'drivers.confirm_today');
  const [route] = await tx.select().from(routes).where(eq(routes.id, input.routeId));
  if (!route) throw new RuleError('not_found');
  const op = await getOperationById(tx, route.operationId);
  await assertNotLocked(tx, op, input.date);
  const view = await routeDay(tx, op.id, input.date, route.id);
  const [row] = await tx.select().from(routeExecutions).where(and(eq(routeExecutions.operationId, op.id), eq(routeExecutions.date, input.date),
    eq(routeExecutions.kind, 'route'), eq(routeExecutions.routeId, route.id)));
  if (!row || !view) return { previous: null, drove: null, sortCodeIds: [] as string[] };
  const previous = { driverId: view.payeeDriverId, contractorId: view.payeeContractorId, rawName: view.rawName, status: view.status as DayStatus };
  const sortCodeIds = (await tx.select().from(executionSortCodes).where(eq(executionSortCodes.executionId, row.id))).map((x) => x.sortCodeId);
  // Work from the client's report already hangs on it: the line can't go, it is left with nobody (not paid).
  const [work] = await tx.select({ id: workRecords.id }).from(workRecords).where(eq(workRecords.executionId, row.id)).limit(1);
  if (work) await writeAssignment(tx, actor, input.date, route.id, { driverId: null, contractorId: null, rawName: null, status: 'no_driver' });
  else await dropPersonRow(tx, actor, row);
  return { previous, drove: row.driverId, sortCodeIds };
}

/** Undo of the ×: the line comes back as it was (who, status, routes). */
export async function restoreRouteRow(tx: Tx, actor: Actor, input: {
  date: string; routeId: string; previous: { driverId: string | null; contractorId: string | null; rawName: string | null; status: DayStatus } | null;
  drove: string | null; sortCodeIds: string[];
}) {
  if (!input.previous) return;
  const { after } = await writeAssignment(tx, actor, input.date, input.routeId, input.previous, 'undo');
  if (input.previous.status === 'off' && input.drove) await tx.update(routeExecutions).set({ driverId: input.drove }).where(eq(routeExecutions.id, after.id));
  if (input.sortCodeIds.length) await setSortCodes(tx, actor, { date: input.date, routeId: input.routeId, sortCodeIds: input.sortCodeIds });
}

/** Takes someone without driver code off today's list ("Didn't work today"). Returns them, for Undo. */
export async function removePersonToday(tx: Tx, actor: Actor, input: { executionId: string }) {
  assertCan(actor, 'drivers.confirm_today');
  const row = await personRow(tx, input.executionId);
  await assertNotLocked(tx, await getOperationById(tx, row.operationId), row.date);
  const sortCodeIds = (await tx.select().from(executionSortCodes).where(eq(executionSortCodes.executionId, row.id))).map((x) => x.sortCodeId);
  await dropPersonRow(tx, actor, row);
  return { date: row.date, driverId: row.driverId!, sortCodeIds };
}

/** The routes of a person without driver code. */
export async function setPersonSortCodes(tx: Tx, actor: Actor, input: { executionId: string; sortCodeIds: string[] }) {
  assertCan(actor, 'drivers.confirm_today');
  const row = await personRow(tx, input.executionId);
  await assertNotLocked(tx, await getOperationById(tx, row.operationId), row.date);
  return replaceSortCodes(tx, actor, row.operationId, row.id, input.sortCodeIds);
}

async function replaceSortCodes(tx: Tx, actor: Actor, opId: string, executionId: string, ids: string[], check = true) {
  const wanted = [...new Set(ids)];
  if (check) {
    const [ex] = await tx.select({ date: routeExecutions.date }).from(routeExecutions).where(eq(routeExecutions.id, executionId));
    if (ex && (await sortCodesTaken(tx, opId, ex.date, wanted, executionId)).length) throw new RuleError('route_taken');
  }
  if (wanted.length) {
    const known = await tx.select({ id: sortCodes.id }).from(sortCodes).where(and(eq(sortCodes.operationId, opId), inArray(sortCodes.id, wanted)));
    if (known.length !== wanted.length) throw new RuleError('not_found');
  }
  const before = (await tx.select({ id: executionSortCodes.sortCodeId }).from(executionSortCodes).where(eq(executionSortCodes.executionId, executionId))).map((x) => x.id);
  if (before.length === wanted.length && before.every((x) => wanted.includes(x)) && (await sortCodesSetOn(tx, [executionId])).size) return wanted;
  await tx.delete(executionSortCodes).where(eq(executionSortCodes.executionId, executionId));
  if (wanted.length) await tx.insert(executionSortCodes).values(wanted.map((sortCodeId) => ({ executionId, sortCodeId, createdBy: actor.userId })));
  await audit(tx, { table: 'execution_sort_codes', recordId: executionId, action: 'update', before: { sortCodeIds: before }, after: { sortCodeIds: wanted }, userId: actor.userId, source: actor.source });
  return wanted;
}

/** Routes set on an execution (null while they are only the usual ones, still a suggestion). */
async function setRoutesOf(tx: Tx, executionId: string | null) {
  if (!executionId || !(await sortCodesSetOn(tx, [executionId])).size) return null;
  return (await tx.select({ id: executionSortCodes.sortCodeId }).from(executionSortCodes).where(eq(executionSortCodes.executionId, executionId))).map((x) => x.id);
}

/**
 * Gives a person a driver code for the day (the admin's step), from their row with or without a code.
 * The person moves to that code with their routes. Whoever was on that code swaps places with them, or,
 * when the person had no code, becomes a person without code (if they were confirmed). A typed code that
 * doesn't exist yet is created with the person as its usual driver.
 */
export async function moveToCode(tx: Tx, actor: Actor, input: {
  date: string; from: { routeId: string } | { executionId: string }; to: { routeId: string } | { newCode: string }; operation?: string;
  /** Swap with whoever has the code (picking a person in the Driver column). Without it, a code in use is refused. */
  swap?: boolean;
}) {
  assertCan(actor, 'drivers.confirm_today');
  const op = await operationFor(tx, input.operation, 'daily_list');
  await assertNotLocked(tx, op, input.date);

  // Who moves, and from where.
  let source: { route: typeof routes.$inferSelect; executionId: string | null } | { person: typeof routeExecutions.$inferSelect };
  let person: { driverId: string | null; contractorId: string | null };
  if ('routeId' in input.from) {
    const [route] = await tx.select().from(routes).where(and(eq(routes.id, input.from.routeId), eq(routes.operationId, op.id)));
    if (!route) throw new RuleError('not_found');
    const here = await onCode(tx, op.id, input.date, route);
    if (!here.payee) throw new RuleError('no_person');
    person = here.payee;
    source = { route, executionId: here.view?.id ?? null };
  } else {
    const row = await personRow(tx, input.from.executionId);
    person = { driverId: row.driverId, contractorId: null };
    source = { person: row };
  }

  // The driver code they move to.
  let target: typeof routes.$inferSelect;
  if ('routeId' in input.to) {
    const [r] = await tx.select().from(routes).where(and(eq(routes.id, input.to.routeId), eq(routes.operationId, op.id)));
    if (!r) throw new RuleError('not_found');
    target = r;
  } else {
    const code = input.to.newCode.trim().toUpperCase().replace(/\s+/g, '');
    if (!/^[A-Z0-9-]{2,12}$/.test(code)) throw new RuleError('route_code_invalid');
    const [clash] = await tx.select().from(routes).where(and(eq(routes.operationId, op.id), eq(routes.code, code)));
    target = clash ?? await createRoute(tx, actor, { operationId: op.id, code, contractorId: null, usualDriverId: person.driverId });
  }
  // A code off the list with nobody saved that day is free (its usual driver isn't proposed on it).
  const wasOffList = !target.active;
  if (!target.active) target = await reactivate(tx, actor, target, null);
  if ('route' in source && source.route.id === target.id) return { code: target.code };

  const onTarget = await onCode(tx, op.id, input.date, target);
  const there = wasOffList && !onTarget.view ? { ...onTarget, payee: null } : onTarget;
  const other = there.payee && !(there.payee.driverId === person.driverId && there.payee.contractorId === person.contractorId) ? there.payee : null;
  // Giving someone a code another person already has on today's list is refused (the screen says who has it).
  if (other && there.view?.status !== 'off' && !input.swap) throw new RuleError('code_in_use');
  const movingRoutes = 'route' in source ? await setRoutesOf(tx, source.executionId) : (await tx.select().from(executionSortCodes).where(eq(executionSortCodes.executionId, source.person.id))).map((x) => x.sortCodeId);
  const thereRoutes = await setRoutesOf(tx, there.view?.id ?? null);

  // The person without code leaves that row first (it holds the payee for the day).
  if ('person' in source) await dropPersonRow(tx, actor, source.person, target.id);
  // A confirmed person already on the target code stays on the list: swapped, or without code.
  if ('route' in source) {
    // Clear the old code first: a payee can't hold two codes the same day.
    await writeAssignment(tx, actor, input.date, source.route.id, { driverId: null, contractorId: null, status: 'no_driver' });
  }
  await assignRoute(tx, actor, { date: input.date, routeId: target.id, payee: person.driverId ? { driverId: person.driverId } : { contractorId: person.contractorId! } }, { moving: true });
  const targetView = (await routeDay(tx, op.id, input.date, target.id))!;
  if (movingRoutes) await replaceSortCodes(tx, actor, op.id, targetView.id, movingRoutes, false);

  if ('route' in source) {
    if (other) {
      await assignRoute(tx, actor, { date: input.date, routeId: source.route.id, payee: other.driverId ? { driverId: other.driverId } : { contractorId: other.contractorId! } }, { moving: true });
      const back = (await routeDay(tx, op.id, input.date, source.route.id))!;
      if (thereRoutes) await replaceSortCodes(tx, actor, op.id, back.id, thereRoutes, false);
    }
    // The routes went with the person: the old code doesn't keep them too.
    if (movingRoutes && !(other && thereRoutes)) {
      const old = await routeDay(tx, op.id, input.date, source.route.id);
      if (old) await replaceSortCodes(tx, actor, op.id, old.id, [], false);
    }
  } else if (other && there.confirmed && other.driverId) {
    const row = await writePersonDay(tx, actor, op.id, input.date, other.driverId);
    if (thereRoutes) await replaceSortCodes(tx, actor, op.id, row.id, thereRoutes, false);
  }
  return { code: target.code };
}

/**
 * "Confirm and send list" (the operator's step): confirms the usual drivers still proposed, then emails the
 * list to everyone marked "Gets the confirmed list of the day" in Team access. Each send is recorded.
 */
export async function sendDayList(tx: Tx, actor: Actor, date: string, operation?: string) {
  assertCan(actor, 'drivers.confirm_today');
  // Sends the list as it is now; confirming is its own button ("Confirm N usual drivers").
  const day = await loadDay(tx, actor, date, operation);
  const op = await operationFor(tx, operation, 'daily_list');
  const people = tforceListPeople(day);
  const codesNoDriver = day.rows.filter((r) => r.status === 'no_driver').map((r) => r.code);
  const res = await emailDayList(tx, actor, { id: op.id, name: op.name }, date, people, codesNoDriver, '/tforce/today');
  return res;
}

/** Emails a confirmed day list to everyone marked for it in Team access, and records the send. */
export async function emailDayList(tx: Tx, actor: Actor, op: { id: string; name: string }, date: string, people: DayListPerson[], codesNoDriver: string[], path: string) {
  const to = await tx.select({ email: users.email, locale: users.locale }).from(users).where(and(eq(users.active, true), eq(users.receivesDayList, true)));
  // Sent before today? Then this one is an update and says what changed.
  const [prev] = await tx.select().from(dayListSends).where(and(eq(dayListSends.operationId, op.id), eq(dayListSends.date, date))).orderBy(desc(dayListSends.sentAt)).limit(1);
  const update = prev ? { at: prev.sentAt.toISOString(), changes: diffDayList((prev.snapshot as DayListPerson[] | null) ?? [], people) } : undefined;
  const [me] = actor.userId ? await tx.select({ name: users.name }).from(users).where(eq(users.id, actor.userId)) : [];
  let sent = 0;
  for (const p of to) if (await sendMail(dayListEmail(isLocale(p.locale) ? p.locale : 'en', p.email, date, me?.name ?? actor.name, people, codesNoDriver, op.name, path, update))) sent++;
  const [row] = await tx.insert(dayListSends).values({ operationId: op.id, date, sentBy: actor.userId, recipients: sent, snapshot: people }).returning();
  await audit(tx, { table: 'day_list_sends', recordId: row!.id, action: 'insert', after: { ...row, people: people.length }, userId: actor.userId, source: actor.source });
  return { recipients: to.length, sent, update: !!update };
}

/** The T-Force list as it would be sent now (by person), to compare with what was sent. */
const listStatus = (s: DayStatus): 'confirmed' | 'proposed' | 'off' => (s === 'off' ? 'off' : s === 'proposed' || s === 'waiting' ? 'proposed' : 'confirmed');

export function tforceListPeople(day: { noCode: { name: string; status: DayStatus; sortCodes: { code: string }[] }[]; rows: { today: { name: string | null; contractorId: string | null }; status: DayStatus; code: string; sortCodes: { code: string }[] }[] }): DayListPerson[] {
  return [
    ...day.noCode.map((p) => ({ name: p.name, code: null, routes: p.sortCodes.map((x) => x.code), contractor: false, status: listStatus(p.status) })),
    ...day.rows.filter((r) => r.today.name && r.status !== 'no_driver')
      .map((r) => ({ name: r.today.name!, code: r.code, routes: r.sortCodes.map((x) => x.code), contractor: !!r.today.contractorId, status: listStatus(r.status) })),
  ];
}
