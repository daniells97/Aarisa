import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Tx } from '~/db/client';
import { drivers, executionView, exceptions, payAdjustments, operations, otherRevenues, payees, reportImportRows, reportImports, reportLayoutColumns, reportLayouts, revenueTypes, routeExecutions, routes, users, workRecords } from '~/db/schema';
import { can } from '~/domain/permissions';
import { editsBetween } from './report-corrections';
import { todayLA, weekStart } from '~/domain/dates';
import { periodFor } from '~/domain/periods';
import { parseWithLayout, type LayoutColumn, type ReportRow, type Suggestion } from '~/integrations/layout';
import { setManualBonus } from './adjustments';
import { assertCan, type Actor } from './actor';
import { audit, type AuditEntry } from './audit';
import { RuleError } from './errors';
import { driverDay, reportRouteDay } from './executions';
import { refreshImportStatus } from './import-status';
import { assertNotLocked, getOperation, type Operation } from './ops';
import { createDriver, createDriverFromReport, createRoute, driverIdsByCode, driverProfile, setHovershipCode, type DriverInput } from './people';
import { recordOtherRevenue, zoneLookup } from './revenue';
import { refreshWeeklyLines } from './settlements';
import { saveImportFile } from './storage';
import { runWeeklyCheck } from './tforce';
import { counts, value, valuationContext } from './valuation';

// Reads any client's report with its saved layout and turns it into executions and work (stage 6c of the
// redesign). Clients whose report names the driver (driver_source = report_code) get one execution per
// driver and day; unknown codes wait as exceptions. Clients whose drivers come from Aarisa's daily list
// get one execution per route and day, joined to the list by the weekly check.

export type ImportOutcome =
  | { status: 'layout_changed'; importId: string; missing: string[]; suggestions: Suggestion[]; header: string[] }
  | {
    status: 'done' | 'partial'; importId: string; rows: number; pieces: number; weeks: string[]; newRoutes: string[];
    /** What the client's report says it pays (its Payment column); null when the file has none or the person can't see money. */
    clientAmountCents: number | null;
    /** Days already loaded that this file replaced, and those kept because they're approved or paid. */
    replaced?: { dates: string[]; kept: string[] } | null;
    badLines: { line: number; message: string }[]; unknownCodes: { code: string; name: string; days: number; packages: number }[];
    totalsMismatch: number[]; stemToReview: number; openExceptions: number;
  }
  | { status: 'failed'; reason: 'dates_already_imported' | 'no_rows' | 'nothing_new'; dates?: string[] }
  | RepeatPreview;

/**
 * A file with days already loaded (client request, Dec 9 2026): nothing is saved; the person sees what's different
 * and chooses to replace those days with the file, load only the days that are new, or cancel.
 */
export interface RepeatPreview {
  status: 'repeated';
  /** The very same file was loaded before. */
  identical: boolean;
  /** Days of the file already loaded, and those that aren't. */
  dates: string[]; newDates: string[];
  /** Days already loaded that are approved or paid: kept as they are whatever is chosen. */
  lockedDates: string[];
  /** Who loaded those days before, and when. */
  previous: { fileName: string | null; at: string; by: string | null }[];
  /** Lines whose pieces differ: a code or route on a day, before (null: wasn't there) and in this file (null: not in it). */
  changes: { date: string; code: string; name: string | null; before: number | null; after: number | null }[];
  counts: { changed: number; added: number; gone: number; same: number };
  /** Changes made by hand on those days, lost if the days are replaced. */
  handEdits: { date: string; route: string | null; payee: string | null; kind: 'corrected' | 'removed'; by: string | null }[];
  canReplace: boolean;
}

export interface ImportProblems {
  badLines?: { line: number; message: string }[];
  unknownCodes?: string[];
  totalsMismatch?: number[];
  stemToReview?: number;
  missing?: string[];
  suggestions?: Suggestion[];
  header?: string[];
}

/** Rows of an unknown driver code, kept on its exception until someone says who it is. */
export interface UnknownDetails { code: string; name: string; importId: string; rows: ReportRow[] }

/** The active layout of an operation, as the reader wants it. */
export async function activeLayout(tx: Tx, operationId: string): Promise<LayoutColumn[]> {
  const [layout] = await tx.select().from(reportLayouts).where(and(eq(reportLayouts.operationId, operationId), eq(reportLayouts.active, true)));
  if (!layout) throw new RuleError('no_layout');
  const cols = await tx.select().from(reportLayoutColumns).where(eq(reportLayoutColumns.layoutId, layout.id)).orderBy(asc(reportLayoutColumns.sortOrder));
  return cols.map((c) => ({
    id: c.id, sourceName: c.sourceName, aliases: c.aliases, meaning: c.meaning, required: c.required,
    serviceTypeId: c.serviceTypeId, tierId: c.tierId, revenueTypeId: c.revenueTypeId,
  }));
}

/** Reason on a bonus that came in a file (Aarisa's workbook), not typed by someone. */
const FILE_BONUS_REASON = 'From the imported file';

const pieceCount = (row: ReportRow) => Object.values(row.quantities).reduce((s, n) => s + n, 0);

/** Pieces of a row as (service, tier, quantity), dropping zeros except when the row has nothing else. */
function piecesOf(row: ReportRow, columns: LayoutColumn[]) {
  const qty = columns.filter((c) => c.meaning === 'quantity' && row.quantities[c.id] != null);
  const pieces = qty.map((c) => ({ serviceTypeId: c.serviceTypeId!, tierId: c.tierId, quantity: row.quantities[c.id]!, column: c.id }));
  const nonZero = pieces.filter((p) => p.quantity > 0);
  // A route-day the client reported with 0 pieces is still a reported day (the weekly check flags it).
  return nonZero.length ? nonZero : pieces.slice(0, 1);
}

interface WriteContext { op: Operation; importId: string; columns: LayoutColumn[]; rowIds: Map<number, string> }

/** Work, bonus and other revenue of one report row, on its execution. */
async function writeRow(tx: Tx, actor: Actor, ctx: WriteContext, executionId: string, payeeId: string | null, row: ReportRow, zoneOf: Map<string, string>, trail: AuditEntry[]) {
  // The client's amount is for the whole row: it rides on the first work record (one per row for T-Force).
  const values = piecesOf(row, ctx.columns).map((p, i) => ({
    executionId, serviceTypeId: p.serviceTypeId, tierId: p.tierId, pieces: p.quantity, source: 'client_report' as const, importId: ctx.importId,
    importRowId: ctx.rowIds.get(row.lines[0]!) ?? null, reportedAmountCents: i === 0 ? row.clientAmountCents ?? null : null,
  }));
  const inserted = values.length ? await tx.insert(workRecords).values(values).returning() : [];
  for (const w of inserted) trail.push({ table: 'work_records', recordId: w.id, action: 'insert', after: w, userId: actor.userId, source: actor.source });
  // A bonus column only exists in Aarisa's own workbook; it starts as a manual bonus.
  if (row.bonusCents && payeeId) await setManualBonus(tx, actor, { executionId, payeeId, amountCents: row.bonusCents, reason: FILE_BONUS_REASON });
  // STEM and similar: the client's revenue, never driver pay (rule 7).
  for (const c of ctx.columns.filter((x) => x.meaning === 'other_revenue')) {
    const cents = row.otherRevenue[c.id];
    if (!cents) continue;
    const [type] = await tx.select({ code: revenueTypes.code }).from(revenueTypes).where(eq(revenueTypes.id, c.revenueTypeId!));
    const s = await recordOtherRevenue(tx, { operationId: ctx.op.id, date: row.date, typeCode: type!.code, executionId, reason: row.otherRevenueReason, amountCents: cents, importId: ctx.importId }, zoneOf);
    trail.push({ table: 'other_revenues', recordId: s.id, action: 'insert', after: s, userId: actor.userId, source: actor.source });
  }
}

/** Rows of one known driver (report_code clients). */
async function writeDriverRows(tx: Tx, actor: Actor, ctx: WriteContext, driverId: string, rows: ReportRow[]) {
  const trail: AuditEntry[] = [];
  const zoneOf = await zoneLookup(tx);
  for (const r of rows) {
    const { row: ex, created } = await driverDay(tx, { operationId: ctx.op.id, date: r.date, driverId, importId: ctx.importId });
    if (created) trail.push({ table: 'route_executions', recordId: ex.id, action: 'insert', after: ex, userId: actor.userId, source: actor.source });
    await writeRow(tx, actor, ctx, ex.id, ex.payeeId, r, zoneOf, trail);
  }
  await audit(tx, trail);
}

export async function importReport(tx: Tx, actor: Actor, input: {
  operation: string; fileName: string; text: string; columnOverride?: Record<string, string>; channel?: 'upload' | 'email';
  /** What to do with days already loaded, once the person has seen the preview. */
  repeat?: 'replace' | 'new_only';
}): Promise<ImportOutcome> {
  assertCan(actor, 'reports.import');
  const op = await getOperation(tx, input.operation);
  const columns = await activeLayout(tx, op.id);
  const sha = createHash('sha256').update(input.text).digest('hex');
  const [found] = await tx.select().from(reportImports).where(and(eq(reportImports.operationId, op.id), eq(reportImports.fileSha256, sha)));
  const identical = !!found && (found.status === 'done' || found.status === 'partial');
  // The same file again: replacing would change nothing, so only the preview is shown.
  if (identical && input.repeat) throw new RuleError('already_imported');
  const previous = identical ? undefined : found;

  const byDriver = op.driverSource === 'report_code';
  const parsed = parseWithLayout(input.text, columns, byDriver ? 'driver_code' : 'route_code', input.columnOverride);
  const fileUrl = identical ? found!.fileUrl : await saveImportFile(op.code, sha, input.text);
  const base = { operationId: op.id, channel: input.channel ?? 'upload', fileName: input.fileName, fileSha256: sha, fileUrl, receivedAt: new Date(), createdBy: actor.userId };
  const save = async (values: Partial<typeof reportImports.$inferInsert> & { periodStart: string; periodEnd: string; status: typeof reportImports.$inferInsert.status }) => {
    if (previous) {
      const [row] = await tx.update(reportImports).set({ ...base, ...values }).where(eq(reportImports.id, previous.id)).returning();
      await audit(tx, { table: 'report_imports', recordId: row!.id, action: 'update', before: previous, after: row, userId: actor.userId, source: actor.source });
      return row!;
    }
    const [row] = await tx.insert(reportImports).values({ ...base, ...values }).returning();
    await audit(tx, { table: 'report_imports', recordId: row!.id, action: 'import', after: row, userId: actor.userId, source: actor.source });
    return row!;
  };

  if (parsed.kind === 'layout_changed') {
    // Nothing else is saved: last week's numbers stay untouched.
    const row = await save({ status: 'layout_changed', periodStart: '1970-01-01', periodEnd: '1970-01-01', problems: { missing: parsed.missing, suggestions: parsed.suggestions, header: parsed.header } satisfies ImportProblems });
    return { status: 'layout_changed', importId: row.id, missing: parsed.missing, suggestions: parsed.suggestions, header: parsed.header };
  }
  if (!parsed.rows.length) return { status: 'failed', reason: 'no_rows' };

  const allDates = [...new Set(parsed.rows.map((r) => r.date))].sort();
  // Rows removed by hand still count: the date was imported.
  const loaded = (await tx.selectDistinct({ date: routeExecutions.date }).from(workRecords).innerJoin(routeExecutions, eq(routeExecutions.id, workRecords.executionId))
    .where(and(eq(routeExecutions.operationId, op.id), eq(workRecords.source, 'client_report'), inArray(routeExecutions.date, allDates)))).map((d) => d.date);
  // Days only waiting on an unknown driver code count as loaded too.
  for (const d of await unknownCodeDates(tx, op.id, allDates)) if (!loaded.includes(d)) loaded.push(d);
  loaded.sort();
  let rowsIn = parsed.rows;
  let replaced: { dates: string[]; kept: string[] } | null = null;
  if (loaded.length) {
    const lockedDates = await lockedOf(tx, op, loaded);
    if (!input.repeat) return repeatPreview(tx, actor, op, columns, parsed.rows, loaded, lockedDates, identical);
    const skip = new Set(input.repeat === 'new_only' ? loaded : lockedDates);
    rowsIn = parsed.rows.filter((r) => !skip.has(r.date));
    if (input.repeat === 'replace') {
      assertCan(actor, 'reports.correct');
      const dropDates = loaded.filter((d) => !skip.has(d));
      await clearReportDays(tx, actor, op, dropDates);
      replaced = { dates: dropDates, kept: lockedDates };
    }
    if (!rowsIn.length) {
      if (!replaced?.dates.length) return { status: 'failed', reason: 'nothing_new' };
    }
  }
  const dates = [...new Set(rowsIn.map((r) => r.date))].sort();
  for (const d of dates) await assertNotLocked(tx, op, d);
  if (!rowsIn.length) {
    // Every day of the file was cleared and the file has no rows left to write: nothing more to do.
    const weeks = [...new Set(replaced!.dates.map(weekStart))];
    if (op.driverSource !== 'report_code') for (const w of weeks) await runWeeklyCheck(tx, actor, op.code, w);
    await refreshWeeklyLines(tx, actor, op.code, weeks);
    return { status: 'failed', reason: 'nothing_new' };
  }

  // Driver codes the portal doesn't know wait as exceptions; their rows join payroll once someone says who it is.
  const idByCode = byDriver ? await driverIdsByCode(tx, op.id) : new Map<string, string>();
  const unknown = new Map<string, ReportRow[]>();
  if (byDriver) for (const r of rowsIn) if (!idByCode.has(r.driverCode!)) unknown.set(r.driverCode!, [...(unknown.get(r.driverCode!) ?? []), r]);

  // The file's own pay totals (Aarisa's workbook) against the portal's rates: catches a rate we don't know about.
  const vctx = await valuationContext(tx, op.id);
  const totalsMismatch = byDriver ? rowsIn.filter((r) => {
    if (r.expectedPayCents == null || !idByCode.has(r.driverCode!)) return false;
    const v = value(vctx, piecesOf(r, columns), null, r.date);
    return !v.missing && v.payCents + r.bonusCents !== r.expectedPayCents;
  }).flatMap((r) => r.lines) : [];

  const status = unknown.size || parsed.problems.length ? 'partial' as const : 'done' as const;
  const imp = await save({
    status, periodStart: dates[0]!, periodEnd: dates.at(-1)!, rowCount: rowsIn.length, columnMap: parsed.columnMap,
    problems: { badLines: parsed.problems, unknownCodes: [...unknown.keys()], totalsMismatch } satisfies ImportProblems,
  });

  // Every line of the file as it arrived, so a record can be traced to its line (stage 6b).
  const rowIds = new Map<number, string>();
  const unknownLines = new Set([...unknown.values()].flat().flatMap((r) => r.lines));
  for (let i = 0; i < parsed.raw.length; i += 500) {
    const chunk = parsed.raw.slice(i, i + 500).map((r) => ({
      importId: imp.id, rowNumber: r.line, rawData: r.data,
      status: r.problem ? 'error' as const : unknownLines.has(r.line) ? 'warning' as const : 'ok' as const,
      problemCode: r.problem ? 'unreadable' : unknownLines.has(r.line) ? 'unknown_driver_code' : null, problemText: r.problem,
    }));
    for (const row of await tx.insert(reportImportRows).values(chunk).returning({ id: reportImportRows.id, line: reportImportRows.rowNumber })) rowIds.set(row.line, row.id);
  }

  const ctx: WriteContext = { op, importId: imp.id, columns, rowIds };
  const newRoutes: string[] = [];
  if (byDriver) {
    const rowsByDriver = new Map<string, ReportRow[]>();
    for (const r of rowsIn) {
      const id = idByCode.get(r.driverCode!);
      if (id) rowsByDriver.set(id, [...(rowsByDriver.get(id) ?? []), r]);
    }
    for (const [driverId, rows] of rowsByDriver) await writeDriverRows(tx, actor, ctx, driverId, rows);
    for (const [code, rows] of unknown) {
      const details: UnknownDetails = { code, name: rows.find((r) => r.driverName)?.driverName ?? '', importId: imp.id, rows };
      const first = rows[0]!.date;
      const [ex] = await tx.insert(exceptions).values({
        operationId: op.id, periodStart: periodFor(op.cycleAnchor, op.payCycle, first).start, date: first, type: 'unknown_driver_code', details,
      }).returning();
      await audit(tx, { table: 'exceptions', recordId: ex!.id, action: 'insert', after: ex, userId: actor.userId, source: 'system' });
    }
  } else {
    // A route code never seen before becomes a new route without a usual driver (the owner sets it up later).
    const routeId = new Map((await tx.select().from(routes).where(eq(routes.operationId, op.id))).map((r) => [r.code, r.id]));
    for (const code of new Set(rowsIn.map((r) => r.routeCode!))) {
      if (routeId.has(code)) continue;
      const r = await createRoute(tx, actor, { operationId: op.id, code, contractorId: null, usualDriverId: null });
      routeId.set(code, r.id);
      newRoutes.push(code);
    }
    const trail: AuditEntry[] = [];
    const zoneOf = await zoneLookup(tx);
    // Each row lands on the execution of its route and day; a day the list never mentioned gets one without a driver.
    for (const r of rowsIn) {
      const { row: ex, created } = await reportRouteDay(tx, { operationId: op.id, date: r.date, routeId: routeId.get(r.routeCode!)!, importId: imp.id });
      if (created) trail.push({ table: 'route_executions', recordId: ex.id, action: 'insert', after: ex, userId: actor.userId, source: actor.source });
      await writeRow(tx, actor, ctx, ex.id, ex.payeeId, r, zoneOf, trail);
    }
    await audit(tx, trail);
  }

  // Other revenue with no known zone or an unusual amount keeps the import partly read until classified.
  const stemToReview = (await tx.select({ id: otherRevenues.id }).from(otherRevenues)
    .where(and(eq(otherRevenues.importId, imp.id), eq(otherRevenues.status, 'needs_review')))).length;
  let finalStatus: 'done' | 'partial' = status;
  if (stemToReview) {
    finalStatus = 'partial';
    const [after] = await tx.update(reportImports).set({ status: 'partial', problems: { ...(imp.problems as ImportProblems), stemToReview } }).where(eq(reportImports.id, imp.id)).returning();
    await audit(tx, { table: 'report_imports', recordId: imp.id, action: 'update', before: imp, after, userId: actor.userId, source: actor.source });
  }

  const weeks = [...new Set([...dates, ...(replaced?.dates ?? [])].map(weekStart))];
  let open = 0;
  if (!byDriver) for (const w of weeks) open += (await runWeeklyCheck(tx, actor, op.code, w)).open;
  await refreshWeeklyLines(tx, actor, op.code, weeks);
  const amounts = rowsIn.filter((r) => r.clientAmountCents != null);
  // Dispatchers load the report but never see what the client pays (rule 9).
  const clientAmountCents = amounts.length && can(actor.role, 'money.view') ? amounts.reduce((s, r) => s + r.clientAmountCents!, 0) : null;
  return {
    status: finalStatus, importId: imp.id, rows: rowsIn.length, pieces: rowsIn.reduce((s, r) => s + pieceCount(r), 0), weeks, newRoutes, clientAmountCents,
    badLines: parsed.problems, totalsMismatch, stemToReview, openExceptions: open, replaced,
    unknownCodes: [...unknown].map(([code, rows]) => ({ code, name: rows.find((r) => r.driverName)?.driverName ?? '', days: rows.length, packages: rows.reduce((s, r) => s + counts(vctx, piecesOf(r, columns)).packages, 0) })),
  };
}

/** Exceptions saved before the generic reader kept Hovership rows as t1…t4, stat, stem and bonus. */
function legacyRows(rows: unknown[], columns: LayoutColumn[]): ReportRow[] {
  const col = (name: string) => columns.find((c) => c.sourceName === name)?.id;
  return rows.map((x) => {
    const r = x as Partial<ReportRow> & { line?: number; t1?: number; t2?: number; t3?: number; t4?: number; stat?: number; stemCents?: number; stemReason?: string | null; bonusCents?: number; driverCode?: string; driverName?: string; date: string };
    if (r.quantities) return r as ReportRow;
    const q: Record<string, number> = {};
    for (const [name, n] of [['Tier 1', r.t1], ['Tier 2', r.t2], ['Tier 3', r.t3], ['Tier 4', r.t4], ['Stat', r.stat]] as const) if (col(name)) q[col(name)!] = n ?? 0;
    return {
      lines: [r.line ?? 0], date: r.date, driverCode: r.driverCode ?? null, driverName: r.driverName ?? null, routeCode: null, quantities: q,
      bonusCents: r.bonusCents ?? 0, otherRevenue: col('Stem') && r.stemCents ? { [col('Stem')!]: r.stemCents } : {}, otherRevenueReason: r.stemReason ?? null, expectedPayCents: null,
    };
  });
}

export type CodeResolution = { action: 'new_driver'; fullName: string; driver?: DriverInput } | { action: 'match'; driverId: string };

/** Partly read import: say who an unknown driver code is, and its rows join payroll. */
export async function resolveUnknownCode(tx: Tx, actor: Actor, exceptionId: string, resolution: CodeResolution) {
  assertCan(actor, 'exceptions.clear');
  const [ex] = await tx.select().from(exceptions).where(eq(exceptions.id, exceptionId));
  if (!ex || ex.type !== 'unknown_driver_code') throw new RuleError('not_found');
  if (ex.status !== 'open') throw new RuleError('already_resolved');
  const details = ex.details as UnknownDetails;
  const op = await getOperationById(tx, ex.operationId);
  const columns = await activeLayout(tx, op.id);
  const rows = legacyRows(details.rows, columns);
  for (const r of rows) await assertNotLocked(tx, op, r.date);

  let driverId: string;
  if (resolution.action === 'new_driver') {
    const name = (resolution.driver?.fullName ?? resolution.fullName).trim() || details.name;
    if (!name) throw new RuleError('name_required');
    if (resolution.driver) {
      // The whole driver form, filled from the report: name, the code, Hovership (client request, Dec 9 2026).
      const d = await createDriverFromReport(tx, actor, { ...resolution.driver, fullName: name, hovershipCode: resolution.driver.hovershipCode || details.code }, details.name ?? null);
      driverId = d.id;
    } else {
    // Created from an import: the owner finishes phone, contractor and aliases in Drivers and rates.
    const d = await createDriver(tx, actor, { fullName: name, hovershipCode: details.code, contractorId: null, phone: null, aliases: [], active: true, setupComplete: false }, todayLA());
    driverId = d.id;
    }
  } else {
    const d = await driverProfile(tx, resolution.driverId, todayLA());
    if (!d) throw new RuleError('not_found');
    if (!d.hovershipCode) await setHovershipCode(tx, actor, d.id, details.code, todayLA());
    driverId = d.id;
  }
  await writeDriverRows(tx, actor, { op, importId: details.importId, columns, rowIds: new Map() }, driverId, rows);
  const [after] = await tx.update(exceptions).set({ status: 'resolved', resolution: 'assigned_driver', resolvedBy: actor.userId, resolvedAt: new Date() })
    .where(eq(exceptions.id, ex.id)).returning();
  await audit(tx, { table: 'exceptions', recordId: ex.id, action: 'update', before: ex, after, userId: actor.userId, source: actor.source });
  await refreshImportStatus(tx, actor, details.importId);
  await refreshWeeklyLines(tx, actor, op.code, [...new Set(rows.map((r) => weekStart(r.date)))]);
  return { driverId };
}

async function getOperationById(tx: Tx, operationId: string) {
  const [row] = await tx.select({ code: operations.code }).from(operations).where(eq(operations.id, operationId));
  if (!row) throw new RuleError('operation_missing');
  return getOperation(tx, row.code);
}

// ---------- a file with days already loaded (client request, Dec 9 2026) ----------

/** Days with rows waiting on an open unknown-driver-code exception. */
async function unknownCodeDates(tx: Tx, operationId: string, dates: string[]) {
  const open = await tx.select().from(exceptions).where(and(eq(exceptions.operationId, operationId), eq(exceptions.type, 'unknown_driver_code'), eq(exceptions.status, 'open')));
  const want = new Set(dates);
  return [...new Set(open.flatMap((e) => ((e.details as UnknownDetails).rows ?? []).map((r) => (r as { date: string }).date)).filter((d) => want.has(d)))];
}

async function lockedOf(tx: Tx, op: Operation, dates: string[]) {
  const out: string[] = [];
  for (const d of dates) {
    try { await assertNotLocked(tx, op, d); } catch (e) { if (e instanceof RuleError) out.push(d); else throw e; }
  }
  return out;
}

/** Pieces per line (route code or driver code) and day, as loaded before: what the client's report said. */
async function loadedLines(tx: Tx, op: Operation, dates: string[]) {
  const out = new Map<string, { date: string; code: string; name: string | null; n: number }>();
  const add = (date: string, code: string, name: string | null, n: number) => {
    const k = `${date}|${code}`;
    const x = out.get(k) ?? { date, code, name, n: 0 };
    x.n += n;
    out.set(k, x);
  };
  if (op.driverSource === 'report_code') {
    const codeOf = new Map<string, string>();
    for (const [code, id] of await driverIdsByCode(tx, op.id)) if (!codeOf.has(id)) codeOf.set(id, code);
    const rows = await tx.select({ date: executionView.date, driver: executionView.payeeDriverId, n: sql<number>`coalesce(${workRecords.reportQuantity}, ${workRecords.pieces})` })
      .from(workRecords).innerJoin(executionView, eq(executionView.id, workRecords.executionId))
      .where(and(eq(executionView.operationId, op.id), eq(workRecords.source, 'client_report'), inArray(executionView.date, dates)));
    const names = new Map((await tx.select({ id: drivers.id, name: payees.displayName }).from(drivers).innerJoin(payees, eq(payees.id, drivers.payeeId))).map((d) => [d.id, d.name]));
    for (const r of rows) add(r.date, (r.driver && codeOf.get(r.driver)) ?? '?', r.driver ? names.get(r.driver) ?? null : null, Number(r.n));
    const columns = await activeLayout(tx, op.id);
    const want = new Set(dates);
    const open = await tx.select().from(exceptions).where(and(eq(exceptions.operationId, op.id), eq(exceptions.type, 'unknown_driver_code'), eq(exceptions.status, 'open')));
    for (const e of open) {
      const d = e.details as UnknownDetails;
      for (const r of legacyRows(d.rows, columns)) if (want.has(r.date)) add(r.date, d.code, d.name || null, pieceCount(r));
    }
  } else {
    const rows = await tx.select({ date: routeExecutions.date, code: routes.code, n: sql<number>`coalesce(${workRecords.reportQuantity}, ${workRecords.pieces})` })
      .from(workRecords).innerJoin(routeExecutions, eq(routeExecutions.id, workRecords.executionId)).innerJoin(routes, eq(routes.id, routeExecutions.routeId))
      .where(and(eq(routeExecutions.operationId, op.id), eq(workRecords.source, 'client_report'), inArray(routeExecutions.date, dates)));
    for (const r of rows) add(r.date, r.code, null, Number(r.n));
  }
  return out;
}

async function repeatPreview(tx: Tx, actor: Actor, op: Operation, columns: LayoutColumn[], rows: ReportRow[], dates: string[], lockedDates: string[], identical: boolean): Promise<RepeatPreview> {
  const before = await loadedLines(tx, op, dates);
  const after = new Map<string, { date: string; code: string; name: string | null; n: number }>();
  const want = new Set(dates);
  for (const r of rows) {
    if (!want.has(r.date)) continue;
    const code = (op.driverSource === 'report_code' ? r.driverCode : r.routeCode) ?? '?';
    const k = `${r.date}|${code}`;
    const x = after.get(k) ?? { date: r.date, code, name: r.driverName ?? null, n: 0 };
    x.n += piecesOf(r, columns).reduce((s, p) => s + p.quantity, 0);
    after.set(k, x);
  }
  const changes: RepeatPreview['changes'] = [];
  const counts = { changed: 0, added: 0, gone: 0, same: 0 };
  for (const k of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(k);
    const a = after.get(k);
    if (b && a && b.n === a.n) { counts.same++; continue; }
    if (b && a) counts.changed++; else if (a) counts.added++; else counts.gone++;
    const x = (a ?? b)!;
    changes.push({ date: x.date, code: x.code, name: b?.name ?? a?.name ?? null, before: b ? b.n : null, after: a ? a.n : null });
  }
  changes.sort((x, y) => x.date.localeCompare(y.date) || x.code.localeCompare(y.code));
  const fileDates = [...new Set(rows.map((r) => r.date))];
  // Who loaded those days before.
  const imps = await tx.selectDistinct({ id: reportImports.id, fileName: reportImports.fileName, at: reportImports.receivedAt, by: users.name })
    .from(workRecords).innerJoin(routeExecutions, eq(routeExecutions.id, workRecords.executionId))
    .innerJoin(reportImports, eq(reportImports.id, workRecords.importId)).leftJoin(users, eq(users.id, reportImports.createdBy))
    .where(and(eq(routeExecutions.operationId, op.id), eq(workRecords.source, 'client_report'), inArray(routeExecutions.date, dates)));
  const edits = (await editsBetween(tx, op.id, dates[0]!, dates.at(-1)!)).filter((e) => want.has(e.date) && !lockedDates.includes(e.date));
  return {
    status: 'repeated', identical, dates, newDates: fileDates.filter((d) => !want.has(d)).sort(), lockedDates,
    previous: imps.sort((a, b) => (b.at ? +b.at : 0) - (a.at ? +a.at : 0)).map((i) => ({ fileName: i.fileName, at: i.at?.toISOString() ?? '', by: i.by })),
    changes: changes.slice(0, 300), counts,
    handEdits: edits.map((e) => ({ date: e.date, route: e.route, payee: e.payee, kind: e.kind, by: e.by })),
    canReplace: can(actor.role, 'reports.correct'),
  };
}

/**
 * Takes out what the client's report brought on these days, so a newer file takes its place: the report's pieces
 * (hand corrections included), the STEM it brought, and unknown-code rows still waiting. Assignments, bonuses and
 * the days themselves stay. Every delete is audited.
 */
async function clearReportDays(tx: Tx, actor: Actor, op: Operation, dates: string[]) {
  if (!dates.length) return;
  const trail: AuditEntry[] = [];
  const recs = await tx.select({ w: workRecords }).from(workRecords).innerJoin(routeExecutions, eq(routeExecutions.id, workRecords.executionId))
    .where(and(eq(routeExecutions.operationId, op.id), eq(workRecords.source, 'client_report'), inArray(routeExecutions.date, dates)));
  const ids = recs.map((r) => r.w.id);
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    await tx.update(exceptions).set({ workRecordId: null }).where(inArray(exceptions.workRecordId, chunk));
    await tx.delete(workRecords).where(inArray(workRecords.id, chunk));
  }
  for (const r of recs) trail.push({ table: 'work_records', recordId: r.w.id, action: 'delete', before: r.w, userId: actor.userId, source: actor.source });
  // A bonus that came in the earlier file goes with it (the new file brings its own); bonuses typed by hand stay.
  const dayExecutions = (await tx.select({ id: routeExecutions.id }).from(routeExecutions).where(and(eq(routeExecutions.operationId, op.id), inArray(routeExecutions.date, dates)))).map((e) => e.id);
  for (let i = 0; i < dayExecutions.length; i += 1000) {
    const gone = await tx.delete(payAdjustments).where(and(inArray(payAdjustments.executionId, dayExecutions.slice(i, i + 1000)), eq(payAdjustments.source, 'manual'), eq(payAdjustments.reason, FILE_BONUS_REASON))).returning();
    for (const a of gone) trail.push({ table: 'pay_adjustments', recordId: a.id, action: 'delete', before: a, userId: actor.userId, source: actor.source });
  }
  const revs = await tx.delete(otherRevenues).where(and(eq(otherRevenues.operationId, op.id), inArray(otherRevenues.date, dates), isNotNull(otherRevenues.importId))).returning();
  for (const r of revs) trail.push({ table: 'other_revenues', recordId: r.id, action: 'delete', before: r, userId: actor.userId, source: actor.source });
  const want = new Set(dates);
  const open = await tx.select().from(exceptions).where(and(eq(exceptions.operationId, op.id), eq(exceptions.type, 'unknown_driver_code'), eq(exceptions.status, 'open')));
  for (const e of open) {
    const d = e.details as UnknownDetails;
    const left = (d.rows ?? []).filter((r) => !want.has((r as { date: string }).date));
    if (left.length === d.rows.length) continue;
    const set = left.length
      ? { details: { ...d, rows: left } }
      : { details: { ...d, rows: [], replaced: true }, status: 'resolved' as const, resolvedBy: actor.userId, resolvedAt: new Date() };
    const [after] = await tx.update(exceptions).set(set).where(eq(exceptions.id, e.id)).returning();
    trail.push({ table: 'exceptions', recordId: e.id, action: 'update', before: e, after, userId: actor.userId, source: actor.source });
  }
  await audit(tx, trail);
}
