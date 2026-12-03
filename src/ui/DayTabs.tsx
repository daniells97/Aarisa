import { Link, useRouteContext } from '@tanstack/react-router';
import { useT } from '~/i18n';
import type { ShellOperation } from './AppShell';

interface DayTab { code: string; name: string; to: '/tforce/today' | '/hovership/today'; op?: string }

/**
 * One tab per active client on Today's drivers (client request, Dec 3 2026: a client added later showed no tab).
 * Clients whose list names the driver by code (T-Force and any added like it) open the daily list; the first
 * client whose report names the driver (Hovership) opens its people-and-routes day. The first client of each kind
 * keeps the plain address, others add ?op=<code>, as in the side menu.
 */
export function dayTabs(ops: ShellOperation[]): DayTab[] {
  const firstList = ops.find((o) => o.driverSource === 'daily_list')?.code;
  const firstReport = ops.find((o) => o.driverSource === 'report_code')?.code;
  const tabs = ops.flatMap((o): DayTab[] => {
    if (o.driverSource === 'daily_list') return [{ code: o.code, name: o.name, to: '/tforce/today', op: o.code === firstList ? undefined : o.code }];
    return o.code === firstReport ? [{ code: o.code, name: o.name, to: '/hovership/today' }] : [];
  });
  // The two first ones as before (T-Force, Hovership), then clients added later in the order they were added.
  const rank = (x: DayTab) => (x.code === firstList ? 0 : x.code === firstReport ? 1 : 2);
  return tabs.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x) - rank(b.x) || a.i - b.i).map(({ x }) => x);
}

export function DayTabs({ current, date }: { current: string; date: string }) {
  const t = useT();
  const { session } = useRouteContext({ from: '/_app' });
  const tabs = dayTabs(session.operations);
  if (tabs.length < 2) return null;
  return (
    <nav className="tabs tabs-contract" aria-label={t('td.tabs')}>
      {tabs.map((x) => (
        <Link key={x.code} to={x.to} search={(x.op ? { date, op: x.op } : { date }) as never} activeOptions={{ exact: true, includeSearch: true }} aria-current={current === x.code ? 'page' : undefined}>{x.name}</Link>
      ))}
    </nav>
  );
}
