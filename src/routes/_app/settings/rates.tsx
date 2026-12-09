import { useState } from 'react';
import { Link, createFileRoute, useRouter } from '@tanstack/react-router';
import { z } from 'zod';
import { useLocale, useT, type MessageKey } from '~/i18n';
import { serviceLabel } from '~/ui/service-label';
import { todayLA } from '~/domain/dates';
import { createContractor, createRate, createService, getSetup, getSortCodesSetup, saveDriver, saveService, setDriverStatus } from '~/server/setup-fns';
import { SortCodesTab } from '~/ui/SortCodesTab';
import { DriverFile } from '~/ui/DriverFile';
import { DriverDialog } from '~/ui/DriverForm';
import { useClientName } from '~/ui/ClientNames';
import { ClientsTab } from '~/ui/ClientsTab';
import {
  Button, CheckField, Dialog, FormError, Icon, PageHead, Panel, Pill, RoutePlate, SelectField, TextField,
  centsToInput, parseAmount, useFormat, useToast,
} from '~/ui';

type Setup = Awaited<ReturnType<typeof getSetup>>;
type Tab = 'rates' | 'drivers' | 'routes' | 'services' | 'clients';

export const Route = createFileRoute('/_app/settings/rates')({
  validateSearch: z.object({
    tab: z.enum(['drivers', 'routes', 'rates', 'services', 'clients']).optional(),
    // Opened from a missing rate (Payroll, Dec 9 2026): that service and tier, from the first day that needs it,
    // and the page to go back to after saving.
    fix: z.string().uuid().optional(), tier: z.string().uuid().optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), back: z.string().regex(/^\/[a-z]/).max(500).optional(),
  }),
  loader: async () => ({ setup: await getSetup(), routes: await getSortCodesSetup() }),
  component: SetupPage,
});

function SetupPage() {
  const t = useT();
  const { setup: data, routes } = Route.useLoaderData();
  const search = Route.useSearch();
  const tab: Tab = search.tab ?? 'drivers'; // the most used tab first (client request, Nov 30 2026)
  return (
    <>
      <PageHead title={t('setup.title')} lead={t('setup.lead')} />
      <nav className="tabs tabs-wrap" aria-label={t('setup.sections')}>
        {(['drivers', 'routes', 'rates', 'services', 'clients'] as const).map((k) => (
          <Link key={k} to="/settings/rates" search={{ tab: k }} aria-current={tab === k ? 'page' : undefined}>{t(`setup.tab.${k}`)}</Link>
        ))}
      </nav>
      {tab === 'rates' && <RatesTab data={data} fix={search.fix ? { serviceTypeId: search.fix, tierId: search.tier ?? null, from: search.from, back: search.back } : undefined} />}
      {tab === 'drivers' && <DriversTab data={data} />}
      {tab === 'routes' && <SortCodesTab data={routes} />}
      {tab === 'services' && <ServicesTab data={data} />}
      {tab === 'clients' && <ClientsTab clients={data.clients} canEdit={data.canEdit} />}
    </>
  );
}

// ---------------------------------------------------------------- rates

type Service = Setup['services'][number];
type RateRow = Setup['rates'][number];
type Tier = Service['tiers'][number] | null;

/** One rate line per service, or one per active tier when the service has tiers (premise 2). Report services first. */
function rateKeys(services: Service[], operations: Setup['operations']) {
  const order = (x: Service) => operations.findIndex((o) => o.code === x.operation) * 10 + (x.fromReport ? 0 : 1);
  return services
    .filter((x) => x.active)
    .sort((a, b) => order(a) - order(b) || (a.code === 'other' ? 1 : 0) - (b.code === 'other' ? 1 : 0) || a.name.localeCompare(b.name))
    .flatMap((x) => {
      const tiers = x.tiers.filter((tr) => tr.active);
      return (tiers.length ? tiers : [null]).map((tier) => ({ service: x, tier: tier as Tier }));
    });
}

interface RateDraft { serviceTypeId?: string; tierId?: string | null; current?: RateRow; start?: string; back?: string; missingFrom?: string }

function RatesTab({ data, fix }: { data: Setup; fix?: { serviceTypeId: string; tierId: string | null; from?: string; back?: string } }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const [history, setHistory] = useState(false);
  const today = todayLA();
  // From a missing rate: its window opens at once, starting on the first day that needs it.
  const [editing, setEditing] = useState<RateDraft | null>(() => {
    if (!fix || !data.canEdit) return null;
    const svc = data.services.find((x) => x.id === fix.serviceTypeId);
    const current = svc ? data.rates.find((r) => r.serviceCode === svc.code && r.operation === svc.operation && r.tierId === fix.tierId && r.current) : undefined;
    return { serviceTypeId: fix.serviceTypeId, tierId: fix.tierId, current, start: fix.from, back: fix.back, missingFrom: fix.from };
  });
  const opName = (code: string) => data.operations.find((o) => o.code === code)?.name ?? code;
  const label = (x: Service, tier: Tier) => (tier ? `${serviceLabel(x, locale)} · ${tier.name}` : serviceLabel(x, locale));

  const rows = rateKeys(data.services, data.operations).map(({ service, tier }) => {
    const all = data.rates.filter((r) => r.serviceCode === service.code && r.operation === service.operation && r.tierId === (tier?.id ?? null));
    return {
      service, tier,
      current: all.find((r) => r.current),
      upcoming: all.filter((r) => r.effectiveFrom > today),
      older: all.filter((r) => !r.current && r.effectiveFrom <= today),
    };
  });

  const statusOf = (service: Service, r: RateRow | undefined) => {
    if (!r) return service.unit === 'job' ? <Pill tone="muted">{t('rates.perJobShort')}</Pill> : <Pill tone="warn">{t('rates.toLoad')}</Pill>;
    if (r.driverRateCents == null) return <Pill tone="warn">{t('rates.driverMissing')}</Pill>;
    return <Pill tone="ok">{t(service.unit === 'job' ? 'rates.defaultAmounts' : 'rates.active')}</Pill>;
  };

  const cells = (service: Service, tier: Tier, r: RateRow | undefined, status: React.ReactNode, action: React.ReactNode) => (
    <>
      <td>{opName(service.operation)}</td>
      <td>{label(service, tier)}</td>
      <td>{t(`unit.${service.unit}` as MessageKey)}</td>
      {data.showMoney && <td className="r num">{r?.clientRateCents != null ? f.money(r.clientRateCents) : '–'}</td>}
      <td className="r num">{r?.driverRateCents != null ? f.money(r.driverRateCents) : '–'}</td>
      {data.showMoney && <td className="r num">{r?.clientRateCents != null && r.driverRateCents != null ? f.money(r.clientRateCents - r.driverRateCents) : '–'}</td>}
      <td className="num">{r ? f.date(r.effectiveFrom) : '–'}</td>
      <td>{status}</td>
      {data.canEdit && <td className="r">{action}</td>}
    </>
  );

  return (
    <Panel title={t('setup.tab.rates')} id="rates"
      aside={data.canEdit && <Button variant="primary" onClick={() => setEditing({})}>{t('rates.add')}</Button>}>
      <div className="panel-body stack">
        <p className="muted" style={{ margin: 0 }}>{t('rates.lead')}</p>
        {!data.showMoney && <p className="notice notice-info" style={{ margin: 0 }}>{t('rates.hiddenMoney')}</p>}
      </div>
      <ul className="hist-cards setup-cards phone-only">
        {rows.flatMap(({ service, tier, current, upcoming, older }) => {
          const name = label(service, tier);
          const card = (r: RateRow | undefined, st: React.ReactNode, action: React.ReactNode, key: string, muted = false) => (
            <li key={key} className={muted ? 'muted' : undefined}>
              <div className="hist-card-top">
                <span><strong>{name}</strong><span className="sub">{opName(service.operation)} · {t(`unit.${service.unit}` as MessageKey)}</span></span>
                {st}
              </div>
              <dl className="card-figures">
                {data.showMoney && <div><dt>{t('rates.clientPays')}</dt><dd className="num">{r?.clientRateCents != null ? f.money(r.clientRateCents) : '–'}</dd></div>}
                <div><dt>{t('rates.driverGets')}</dt><dd className="num">{r?.driverRateCents != null ? f.money(r.driverRateCents) : '–'}</dd></div>
                {data.showMoney && <div><dt>{t('rates.aarisaKeeps')}</dt><dd className="num">{r?.clientRateCents != null && r.driverRateCents != null ? f.money(r.clientRateCents - r.driverRateCents) : '–'}</dd></div>}
                <div><dt>{t('rates.starts')}</dt><dd className="num">{r ? f.date(r.effectiveFrom) : '–'}</dd></div>
              </dl>
              {action && <span className="card-actions">{action}</span>}
            </li>
          );
          const change = data.canEdit && (
            <Button aria-label={t(current ? 'rates.changeNamed' : 'rates.setNamed', { name })}
              onClick={() => setEditing({ serviceTypeId: service.id, tierId: tier?.id ?? null, current })}>
              {t(current ? 'rates.change' : service.unit === 'job' ? 'rates.setDefault' : 'rates.add')}
            </Button>
          );
          return [
            ...upcoming.map((r) => card(r, <Pill tone="waiting">{t('rates.upcoming')}</Pill>, null, r.id)),
            card(current, statusOf(service, current), change, `${service.id}-${tier?.id ?? ''}`),
            ...(history ? older.map((r) => card(r, <Pill tone="muted">{t('rates.replaced')}</Pill>, null, r.id, true)) : []),
          ];
        })}
      </ul>
      <div className="table-wrap desktop-only">
        <table>
          <thead>
            <tr>
              <th scope="col">{t('rates.client')}</th><th scope="col">{t('rates.service')}</th><th scope="col">{t('rates.paidPer')}</th>
              {data.showMoney && <th scope="col" className="r">{t('rates.clientPays')}</th>}
              <th scope="col" className="r">{t('rates.driverGets')}</th>
              {data.showMoney && <th scope="col" className="r">{t('rates.aarisaKeeps')}</th>}
              <th scope="col">{t('rates.starts')}</th><th scope="col">{t('rates.status')}</th>
              {data.canEdit && <th scope="col"><span className="visually-hidden">{t('team.actions')}</span></th>}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ service, tier, current, upcoming, older }) => {
              const name = label(service, tier);
              const change = (
                <Button size="sm" aria-label={t(current ? 'rates.changeNamed' : 'rates.setNamed', { name })}
                  onClick={() => setEditing({ serviceTypeId: service.id, tierId: tier?.id ?? null, current })}>
                  {t(current ? 'rates.change' : service.unit === 'job' ? 'rates.setDefault' : 'rates.add')}
                </Button>
              );
              return [
                ...upcoming.map((r) => <tr key={r.id}>{cells(service, tier, r, <Pill tone="waiting">{t('rates.upcoming')}</Pill>, null)}</tr>),
                <tr key={`${service.id}-${tier?.id ?? ''}`}>{cells(service, tier, current, statusOf(service, current), change)}</tr>,
                ...(history ? older.map((r) => <tr key={r.id} className="muted">{cells(service, tier, r, <Pill tone="muted">{t('rates.replaced')}</Pill>, null)}</tr>) : []),
              ];
            })}
          </tbody>
        </table>
      </div>
      <div className="panel-body row" style={{ paddingTop: 16 }}>
        <Button size="sm" aria-pressed={history} onClick={() => setHistory((h) => !h)}>{t(history ? 'rates.hideHistory' : 'rates.showHistory')}</Button>
        <span className="muted" style={{ fontSize: 13.5 }}>{t('rates.jobNote')}</span>
      </div>
      {editing && <RateDialog data={data} draft={editing} onClose={() => setEditing(null)} />}
    </Panel>
  );
}

/** Adds a rate, or "changes" one: a change is a new rate with its own start date (rule 2); the old one stays for past weeks. */
function RateDialog({ data, draft, onClose }: { data: Setup; draft: RateDraft; onClose: () => void }) {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const router = useRouter();
  const toast = useToast();
  const choices = data.services.filter((x) => x.active);
  const [serviceTypeId, setService] = useState(draft.serviceTypeId ?? choices[0]?.id ?? '');
  const [tierId, setTier] = useState<string>(draft.tierId ?? '');
  const [reason, setReason] = useState('');
  const [client, setClient] = useState(centsToInput(draft.current?.clientRateCents));
  const [driver, setDriver] = useState(centsToInput(draft.current?.driverRateCents));
  const [start, setStart] = useState(draft.start ?? todayLA());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const service = data.services.find((x) => x.id === serviceTypeId);
  const tiers = service?.tiers.filter((tr) => tr.active) ?? [];
  const tiered = tiers.length > 0;
  const tier = tiers.find((tr) => tr.id === tierId) ?? tiers[0] ?? null;
  const clientCents = parseAmount(client);
  const driverCents = parseAmount(driver);
  const fixed = draft.serviceTypeId != null;
  const name = service ? (tier ? `${serviceLabel(service, locale)}, ${tier.name}` : serviceLabel(service, locale)) : '';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (clientCents === undefined || driverCents === undefined) return setError(t('error.invalid_amount'));
    // Filling days before the current rate (a missing rate) is allowed; a change starts after it.
    if (draft.current && !draft.missingFrom && start <= draft.current.effectiveFrom) return setError(t('error.start_after_current', { date: f.date(draft.current.effectiveFrom) }));
    setBusy(true);
    try {
      const res = await createRate({ data: {
        serviceTypeId, tierId: tier?.id ?? null, clientRateCents: data.showMoney ? clientCents : (draft.current?.clientRateCents ?? null),
        driverRateCents: driverCents, effectiveFrom: start, reason: reason.trim() || null,
      } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      toast(t('rates.saved', { date: f.date(start) }));
      if (draft.back) { router.history.push(draft.back); return; }
      await router.invalidate();
      onClose();
    } catch {
      setError(t('error.generic'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title={draft.missingFrom ? t('rates.missingTitle', { name }) : draft.current ? t('rates.changeTitle', { name }) : t('rates.dialogTitle')}>
      <form onSubmit={submit} className="stack">
        {draft.missingFrom && <p className="notice" role="note" style={{ margin: 0 }}>{t('rates.missingHint', { date: f.date(draft.missingFrom) })}</p>}
        {draft.current && !draft.missingFrom && <p className="notice notice-info" style={{ margin: 0 }}>{t('rates.changeHint', { date: f.date(draft.current.effectiveFrom) })}</p>}
        {!fixed && (
          <SelectField label={t('rates.service')} value={serviceTypeId} onChange={(e) => setService(e.target.value)}>
            {choices.map((x) => <option key={x.id} value={x.id}>{data.operations.find((o) => o.code === x.operation)?.name} · {serviceLabel(x, locale)}</option>)}
          </SelectField>
        )}
        {tiered && !fixed && (
          <SelectField label={t('rates.tier')} value={tier?.id ?? ''} onChange={(e) => setTier(e.target.value)}>
            {tiers.map((tr) => <option key={tr.id} value={tr.id}>{tr.name}</option>)}
          </SelectField>
        )}
        {service?.unit === 'job' && <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>{t('rates.jobDefaultHint')}</p>}
        <div className="grid-2">
          {data.showMoney && (
            <TextField label={t('rates.clientPays')} inputMode="decimal" value={client} onChange={(e) => setClient(e.target.value)}
              hint={t('rates.leaveBlank')} error={clientCents === undefined ? t('error.invalid_amount') : undefined} />
          )}
          <TextField label={t('rates.driverGets')} inputMode="decimal" value={driver} onChange={(e) => setDriver(e.target.value)}
            hint={t('rates.leaveBlank')} error={driverCents === undefined ? t('error.invalid_amount') : undefined} />
        </div>
        <TextField label={t('rates.starts')} type="date" required value={start} onChange={(e) => setStart(e.target.value)} />
        <TextField label={t('rates.reason')} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} hint={t('rates.reasonHint')} />
        <FormError>{error}</FormError>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={() => (draft.back ? router.history.push(draft.back) : onClose())}>{t(draft.back ? 'rates.backToPayroll' : 'common.cancel')}</Button>
          <Button type="submit" variant="primary" disabled={busy}>{t('rates.save')}</Button>
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- drivers

type Driver = Setup['drivers'][number];

function DriversTab({ data }: { data: Setup }) {
  const t = useT();
  const clientName = useClientName();
  const [editing, setEditing] = useState<Driver | 'new' | null>(null);
  const [addingContractor, setAddingContractor] = useState(false);
  const [file, setFile] = useState<Driver | null>(null);
  // Search (client request, Nov 30 2026): name or other names, Hovership code, driver code, phone, email, contractor.
  const [q, setQ] = useState('');
  const norm = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const words = norm(q).split(/\s+/).filter(Boolean);
  const shown = words.length === 0 ? data.drivers : data.drivers.filter((d) => {
    const text = norm([d.fullName, ...d.aliases, d.hovershipCode ?? '', ...d.usualRoutes, d.phone ?? '', (d.phone ?? '').replace(/\D/g, ''), d.email ?? '',
      d.contractorId ? contractorName(d.contractorId) : ''].join(' '));
    return words.every((w) => text.includes(w));
  });
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  const contractorName = (id: string | null) => (id ? data.contractors.find((c) => c.id === id)?.name ?? '' : t('drivers.aarisa'));
  const platform = (d: Driver) => (d.worksTforce && d.worksHovership ? t('drivers.both')
    : [d.worksTforce && clientName('tforce'), d.worksHovership && clientName('hovership')].filter(Boolean).join(', ') || t('drivers.noPlatform'));
  // Tapping the status switches Active / Inactive, with Undo. "Finish setup" opens the form instead.
  const setActive = async (d: Driver, active: boolean, undo = true) => {
    const res = await setDriverStatus({ data: { id: d.id, active } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
    toast(t(active ? 'drivers.nowActive' : 'drivers.nowInactive', { name: d.fullName }), undo ? () => setActive(d, !active, false) : undefined);
  };
  const status = (d: Driver) => {
    if (!d.setupComplete) return data.canEdit
      ? <button type="button" className="pill-btn" onClick={() => setEditing(d)} aria-label={t('drivers.editNamed', { name: d.fullName })}><Pill tone="warn">{t('drivers.finishSetup')}</Pill></button>
      : <Pill tone="warn">{t('drivers.finishSetup')}</Pill>;
    const pill = d.active ? <Pill tone="ok">{t('team.active')}</Pill> : <Pill tone="muted">{t('pill.inactive')}</Pill>;
    if (!data.canEdit) return pill;
    return (
      <button type="button" className="pill-btn" onClick={() => setActive(d, !d.active)}
        aria-label={t(d.active ? 'drivers.makeInactive' : 'drivers.makeActive', { name: d.fullName })}>
        {pill}<Icon name="chevronDown" width={14} height={14} />
      </button>
    );
  };
  return (
    <>
      <Panel title={t('setup.tab.drivers')} id="drivers"
        aside={data.canEdit && <Button variant="primary" onClick={() => setEditing('new')}>{t('drivers.add')}</Button>}>
        <div className="panel-body driver-search">
          <TextField type="search" label={t('drivers.search')} placeholder={t('drivers.searchHint')} value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
          <p className="muted" role="status" style={{ margin: 0, fontSize: 14 }}>
            {words.length ? (shown.length ? t('drivers.found', { count: shown.length, total: data.drivers.length }) : t('drivers.noneFound', { q: q.trim() })) : t('drivers.total', { count: data.drivers.length })}
          </p>
        </div>
        <ul className="hist-cards setup-cards phone-only">
          {shown.map((d) => (
            <li key={d.id}>
              <div className="hist-card-top">
                <strong>{d.fullName}</strong>
                {status(d)}
              </div>
              <span className="muted">{[d.hovershipCode, platform(d), d.contractorId ? contractorName(d.contractorId) : t('drivers.aarisa')].filter(Boolean).join(' · ')}</span>
              {d.usualRoutes.length > 0 && <span className="row" style={{ gap: 6 }}>{d.usualRoutes.map((r) => <RoutePlate key={r} code={r} size="sm" />)}</span>}
              {(d.phone || d.email) && (
                <span className="row" style={{ gap: 12 }}>
                  {d.phone && <a href={`tel:${d.phone}`}>{d.phone}</a>}
                  {d.email && <a href={`mailto:${d.email}`} style={{ overflowWrap: 'anywhere' }}>{d.email}</a>}
                </span>
              )}
              {(d.openNotes > 0 || d.owedCents > 0) && (
                <span className="row" style={{ gap: 6 }}>
                  {d.openNotes > 0 && <Pill tone="muted">{t('df.notesCount', { count: d.openNotes })}</Pill>}
                  {d.owedCents > 0 && <Pill tone="waiting">{t('df.owes', { amount: f.money(d.owedCents) })}</Pill>}
                </span>
              )}
              <span className="card-actions">
                <Button aria-label={t('df.openNamed', { name: d.fullName })} onClick={() => setFile(d)}>{t('df.open')}</Button>
                {data.canEdit && <Button aria-label={t('drivers.editNamed', { name: d.fullName })} onClick={() => setEditing(d)}>{t('drivers.edit')}</Button>}
              </span>
            </li>
          ))}
        </ul>
        <div className="table-wrap desktop-only">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('drivers.name')}</th><th scope="col">{t('drivers.drivesFor')}</th><th scope="col">{t('drivers.worksFor')}</th>
                <th scope="col">{t('drivers.usualRoute')}</th><th scope="col">{t('rates.status')}</th>
                <th scope="col"><span className="visually-hidden">{t('team.actions')}</span></th>
              </tr>
            </thead>
            <tbody>
              {shown.map((d) => (
                <tr key={d.id}>
                  <td>
                    <strong>{d.fullName}</strong>{d.hovershipCode && <span className="sub">{d.hovershipCode}</span>}
                    {(d.openNotes > 0 || d.owedCents > 0) && (
                      <span className="row" style={{ gap: 6, marginTop: 4 }}>
                        {d.openNotes > 0 && <Pill tone="muted">{t('df.notesCount', { count: d.openNotes })}</Pill>}
                        {d.owedCents > 0 && <Pill tone="waiting">{t('df.owes', { amount: f.money(d.owedCents) })}</Pill>}
                      </span>
                    )}
                  </td>
                  <td>{d.worksTforce && d.worksHovership ? <Pill tone="ok">{t('drivers.both')}</Pill> : platform(d)}</td>
                  <td>{d.contractorId ? <Pill tone="contractor">{contractorName(d.contractorId)}</Pill> : t('drivers.aarisa')}</td>
                  <td>{d.usualRoutes.length ? <span className="row" style={{ gap: 6 }}>{d.usualRoutes.map((r) => <RoutePlate key={r} code={r} size="sm" />)}</span> : <span className="muted">{t('drivers.none')}</span>}</td>
                  <td>{status(d)}</td>
                  <td className="r">
                    <span className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                      <Button size="sm" aria-label={t('df.openNamed', { name: d.fullName })} onClick={() => setFile(d)}>{t('df.open')}</Button>
                      {data.canEdit && <Button size="sm" aria-label={t('drivers.editNamed', { name: d.fullName })} onClick={() => setEditing(d)}>{t('drivers.edit')}</Button>}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Panel title={t('drivers.contractorsTitle')} id="contractors"
        aside={data.canEdit && <Button onClick={() => setAddingContractor(true)}>{t('drivers.addContractor')}</Button>}>
        <ul className="hist-cards setup-cards phone-only">
          {data.contractors.map((c) => (
            <li key={c.id}>
              <div className="hist-card-top">
                <strong>{c.name}</strong>
                {c.active ? <Pill tone="ok">{t('team.active')}</Pill> : <Pill tone="muted">{t('pill.inactive')}</Pill>}
              </div>
              {c.routes.length > 0 ? <span className="row" style={{ gap: 6 }}>{c.routes.map((r) => <RoutePlate key={r} code={r} size="sm" />)}</span> : <span className="muted">{t('drivers.none')}</span>}
            </li>
          ))}
        </ul>
        <div className="table-wrap desktop-only">
          <table>
            <thead><tr><th scope="col">{t('drivers.name')}</th><th scope="col">{t('drivers.contractorRoutes')}</th><th scope="col">{t('rates.status')}</th></tr></thead>
            <tbody>
              {data.contractors.map((c) => (
                <tr key={c.id}>
                  <td><strong>{c.name}</strong> <Pill tone="contractor">{t('pill.contractor')}</Pill></td>
                  <td>{c.routes.length ? <span className="row" style={{ gap: 6 }}>{c.routes.map((r) => <RoutePlate key={r} code={r} size="sm" />)}</span> : <span className="muted">{t('drivers.none')}</span>}</td>
                  <td>{c.active ? <Pill tone="ok">{t('team.active')}</Pill> : <Pill tone="muted">{t('pill.inactive')}</Pill>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      {editing && <SetupDriverDialog data={data} driver={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {addingContractor && <ContractorDialog onClose={() => setAddingContractor(false)} />}
      {file && <DriverFile driverId={file.id} name={file.fullName} onClose={() => setFile(null)} />}
    </>
  );
}

function SetupDriverDialog({ data, driver, onClose }: { data: Setup; driver: Driver | null; onClose: () => void }) {
  const t = useT();
  const router = useRouter();
  const toast = useToast();
  return (
    <DriverDialog driver={driver} contractors={data.contractors} onClose={onClose}
      save={async (input) => {
        const res = await saveDriver({ data: { id: driver?.id ?? null, driver: input } });
        return res.ok ? { ok: true, value: { id: res.value, name: input.fullName } } : res;
      }}
      onSaved={async () => { toast(t('drivers.saved')); await router.invalidate(); }} />
  );
}

function ContractorDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const router = useRouter();
  const toast = useToast();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await createContractor({ data: { name } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      toast(t('drivers.contractorSaved'));
      await router.invalidate();
      onClose();
    } catch {
      setError(t('error.generic'));
    }
  };
  return (
    <Dialog open onClose={onClose} title={t('drivers.addContractor')}>
      <form onSubmit={submit} className="stack">
        <TextField label={t('drivers.contractorName')} required value={name} onChange={(e) => setName(e.target.value)} />
        <FormError>{error}</FormError>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary">{t('drivers.saveContractor')}</Button>
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- services

function ServicesTab({ data }: { data: Setup }) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState<Service | 'new' | null>(null);
  const opName = (code: string) => data.operations.find((o) => o.code === code)?.name ?? code;
  const list = [...data.services].sort((a, b) => Number(b.active) - Number(a.active) || a.operation.localeCompare(b.operation) || Number(b.fromReport) - Number(a.fromReport) || a.name.localeCompare(b.name));
  return (
    <Panel title={t('setup.tab.services')} id="services"
      aside={data.canEdit && <Button variant="primary" onClick={() => setEditing('new')}>{t('services.add')}</Button>}>
      <p className="panel-body muted" style={{ margin: 0 }}>{t('services.lead')}</p>
      <ul className="hist-cards setup-cards phone-only">
        {list.map((x) => (
          <li key={x.id} className={x.active ? undefined : 'muted'}>
            <div className="hist-card-top">
              <span><strong>{serviceLabel(x, locale)}</strong><span className="sub">{opName(x.operation)} · {t(`unit.${x.unit}` as MessageKey)}</span></span>
              {data.canEdit && <Button size="sm" aria-label={t('drivers.editNamed', { name: serviceLabel(x, locale) })} onClick={() => setEditing(x)}>{t('drivers.edit')}</Button>}
            </div>
            <span className="row" style={{ gap: 6 }}>
              {!x.active && <Pill tone="muted">{t('pill.inactive')}</Pill>}
              <Pill tone={x.fromReport ? 'ok' : 'muted'}>{t(x.fromReport ? 'services.fromReport' : 'services.logged')}</Pill>
              {x.requiresOrderNumber && <Pill tone="warn">{t('services.needsOrder')}</Pill>}
              {x.requiresNote && <Pill tone="muted">{t('services.needsNote')}</Pill>}
            </span>
          </li>
        ))}
      </ul>
      <div className="table-wrap desktop-only">
        <table>
          <thead>
            <tr>
              <th scope="col">{t('rates.service')}</th><th scope="col">{t('rates.client')}</th><th scope="col">{t('rates.paidPer')}</th><th scope="col">{t('rates.status')}</th>
              {data.canEdit && <th scope="col"><span className="visually-hidden">{t('team.actions')}</span></th>}
            </tr>
          </thead>
          <tbody>
            {list.map((x) => (
              <tr key={x.id} className={x.active ? undefined : 'muted'}>
                <td><strong>{serviceLabel(x, locale)}</strong>{locale === 'es' ? x.nameEs && x.nameEs !== x.name && <span className="sub">{x.name}</span> : x.nameEs && x.nameEs !== x.name && <span className="sub" lang="es">{x.nameEs}</span>}</td>
                <td>{opName(x.operation)}</td>
                <td>{t(`unit.${x.unit}` as MessageKey)}</td>
                <td className="row" style={{ gap: 6 }}>
                  {!x.active && <Pill tone="muted">{t('pill.inactive')}</Pill>}
                  <Pill tone={x.fromReport ? 'ok' : 'muted'}>{t(x.fromReport ? 'services.fromReport' : 'services.logged')}</Pill>
                  {x.requiresOrderNumber && <Pill tone="warn">{t('services.needsOrder')}</Pill>}
                  {x.requiresNote && <Pill tone="muted">{t('services.needsNote')}</Pill>}
                </td>
                {data.canEdit && <td className="r"><Button size="sm" aria-label={t('drivers.editNamed', { name: serviceLabel(x, locale) })} onClick={() => setEditing(x)}>{t('drivers.edit')}</Button></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && <ServiceDialog operations={data.operations} service={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </Panel>
  );
}

function ServiceDialog({ operations, service, onClose }: { operations: Setup['operations']; service: Service | null; onClose: () => void }) {
  const t = useT();
  const router = useRouter();
  const toast = useToast();
  const [form, setForm] = useState({
    // Extra-job services live with a daily-list contract (T-Force first).
    operation: service?.operation ?? operations.find((o) => o.driverSource === 'daily_list')?.code ?? operations[0]?.code ?? '',
    name: service?.name ?? '', nameEs: service?.nameEs ?? '',
    requiresOrderNumber: service?.requiresOrderNumber ?? false, requiresNote: service?.requiresNote ?? false,
    active: service?.active ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((s) => ({ ...s, [k]: v }));
  const fromReport = service?.fromReport ?? false;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const common = { name: form.name, nameEs: form.nameEs || null, requiresOrderNumber: form.requiresOrderNumber, requiresNote: form.requiresNote };
      const res = service
        ? await saveService({ data: { id: service.id, ...common, active: form.active } })
        : await createService({ data: { ...common, operation: form.operation } });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      toast(t('services.saved'));
      await router.invalidate();
      onClose();
    } catch {
      setError(t('error.generic'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title={service ? t('drivers.editNamed', { name: service.name }) : t('services.add')}>
      <form onSubmit={submit} className="stack">
        {!service && (
          <>
            <SelectField label={t('rates.client')} value={form.operation} onChange={(e) => set('operation', e.target.value)}>
              {operations.map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
            </SelectField>
            <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>{t('services.newHint')}</p>
          </>
        )}
        <div className="grid-2">
          <TextField label={t('services.nameEn')} required value={form.name} onChange={(e) => set('name', e.target.value)} />
          <TextField label={t('services.nameEs')} lang="es" value={form.nameEs} onChange={(e) => set('nameEs', e.target.value)} />
        </div>
        {fromReport ? <p className="notice notice-info" style={{ margin: 0 }}>{t('services.reportLocked')}</p> : (
          <>
            <CheckField label={t('services.needsOrder')} checked={form.requiresOrderNumber} onChange={(e) => set('requiresOrderNumber', e.target.checked)} />
            <CheckField label={t('services.needsNote')} checked={form.requiresNote} onChange={(e) => set('requiresNote', e.target.checked)} />
            {service && <CheckField label={t('services.activeLabel')} checked={form.active} onChange={(e) => set('active', e.target.checked)} />}
            {service && !form.active && <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>{t('services.inactiveHint')}</p>}
          </>
        )}
        <FormError>{error}</FormError>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" disabled={busy}>{t('services.save')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
