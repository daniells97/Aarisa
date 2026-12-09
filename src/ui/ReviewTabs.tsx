import { useEffect, useState } from 'react';
import { Link, useRouterState } from '@tanstack/react-router';
import { useT } from '~/i18n';
import { getReviewSummary } from '~/server/tforce-fns';

type Summary = Awaited<ReturnType<typeof getReviewSummary>>;

// The last tabs of each week, so switching client (a new page) shows them at once instead of after a fetch.
const shown = new Map<string, Summary>();

/**
 * Reports and weekly check is one menu item with a tab per active client (client request, Dec 8 2026), like
 * Today's drivers. Each tab says what that client still needs this week, so it is also the summary: no report
 * yet, exceptions open, ready for payroll or closed. A client added later gets its tab on its own.
 * The open tab: same kind of week page and the same ?op= (none for the first client of each kind). `version` is the page's own data: when it reloads (an upload, a resolved exception) the tabs refresh too.
 */
export function ReviewTabs({ start, version, initial }: { start: string; version: unknown; initial?: Summary }) {
  const t = useT();
  const path = useRouterState({ select: (x) => x.location.pathname });
  const op = useRouterState({ select: (x) => (x.location.search as { op?: string }).op });
  const [rows, setRows] = useState<Summary | null>(initial ?? shown.get(start) ?? null);
  useEffect(() => {
    let live = true;
    setRows(initial ?? shown.get(start) ?? null);
    getReviewSummary({ data: { start } }).then((r) => { shown.set(start, r); if (live) setRows(r); }).catch(() => {});
    return () => { live = false; };
  }, [start, version]);
  if (!rows || rows.length < 2) return null;
  const status = (r: Summary[number]) =>
    r.state === 'waiting' ? t('rv.waiting') : r.state === 'open' ? (r.open === 1 ? t('rv.openOne') : t('rv.open', { count: r.open })) : r.state === 'ready' ? t('rv.ready') : t('rv.locked');
  return (
    <nav className="tabs tabs-contract tabs-review" aria-label={t('rv.tabs')}>
      {rows.map((r) => (
        <Link key={r.code} to={r.kind === 'daily_list' ? '/tforce/week/$weekId' : '/hovership/week/$weekId'} params={{ weekId: start }}
          search={{ op: r.op } as never} activeOptions={{ exact: true, includeSearch: true, explicitUndefined: true }}
          aria-current={path.startsWith(r.kind === 'daily_list' ? '/tforce/week' : '/hovership/week') && op === r.op ? 'page' : undefined}>
          <span>{r.name}</span>
          <small className={`rv-state rv-${r.state}`}>{status(r)}</small>
        </Link>
      ))}
    </nav>
  );
}
