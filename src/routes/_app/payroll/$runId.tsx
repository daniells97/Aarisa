import { useState } from 'react';
import { Link, createFileRoute, useNavigate, useRouter } from '@tanstack/react-router';
import { useT, type MessageKey } from '~/i18n';
import { approve, getPaymentStatement, getRun, markPaid, removePayment, reopen, setEarlier } from '~/server/payroll-fns';
import { PaymentPeople, MarkAllPaid } from '~/ui/PaymentPeople';
import { deductFromRun, getRunLoans, undoDeduction } from '~/server/ledger-fns';
import { CheckField, TextField, parseAmount } from '~/ui';
import { Button, Dialog, Figures, Icon, PageHead, Panel, Pill, WarningDiamond, buttonClass, useFormat, useToast } from '~/ui';
import { blockerText, rangeText, statusTone } from '~/ui/payroll-text';
import { useClientName } from '~/ui/ClientNames';

type Run = Awaited<ReturnType<typeof getRun>>;

export const Route = createFileRoute('/_app/payroll/$runId')({
  loader: async ({ params }) => {
    const [run, loans] = await Promise.all([getRun({ data: { runId: params.runId } }), getRunLoans({ data: { runId: params.runId } })]);
    // An approved payment shows everything it paid, person by person (Dec 16 2026).
    const statement = run.status === 'approved' || run.status === 'paid' ? await getPaymentStatement({ data: { runId: params.runId } }) : null;
    return { ...run, loans, statement };
  },
  component: RunPage,
});

function RunPage() {
  const t = useT();
  const opName = useClientName();
  const f = useFormat();
  const run = Route.useLoaderData();
  const router = useRouter();
  const toast = useToast();
  const [approving, setApproving] = useState(false);
  const navigate = useNavigate();
  const range = rangeText(run.period, t, f);
  // Pieces and the daily-list check for every client whose list names the driver (T-Force, METRICS…), not by name.
  const tforce = run.driverSource === 'daily_list';
  // Without a rate the amounts are unknown, not zero.
  const noRate = run.blockers.some((b) => b.kind === 'missing_rates');
  const money = (c: number | null) => (noRate ? '–' : f.money(c));
  const frozen = run.status === 'approved' || run.status === 'paid';

  const act = async (fn: () => Promise<{ ok: true } | { ok: false; code: string }>, okMessage: MessageKey) => {
    const res = await fn();
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    toast(t(okMessage));
    await router.invalidate();
  };

  const approveReason = !run.canApprove && (run.status === 'draft' || run.status === 'ready' || run.status === 'reopened')
    ? (run.blockers.length ? t('pay.notReadyReason', { reason: run.blockers.map((b) => blockerText(b, t, f)).join('; ') }) : t('pay.ownerOnly'))
    : undefined;

  return (
    <>
      <PageHead
        title={t('pay.runTitle', { operation: opName(run.operation), range })}
        lead={<span className="row" style={{ gap: 8 }}>
          <Pill tone={statusTone[run.status]}>{t(`pay.status.${run.status}`)}</Pill>
          {run.approvedAt && <span>{t('pay.approvedOn', { when: f.dateTime(run.approvedAt), who: run.approvedBy ?? '' })}</span>}
        </span>}
        actions={
          <div className="row" style={{ alignItems: 'flex-start' }}>
            {run.canExport && (
              <a className={buttonClass()} href={`/payroll-export/${run.runId}`} download>
                <Icon name="download" width={18} height={18} />{t(frozen ? 'pp.excel' : 'pay.exportDraft')}
              </a>
            )}
            {run.canDelete && <Button onClick={async () => {
              const res = await removePayment({ data: { runId: run.runId } });
              if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
              toast(t('pm.deleted'));
              await navigate({ to: '/payroll', search: { show: 'payments' } });
            }}>{t('pm.delete')}</Button>}
            {run.canReopen && <Button onClick={() => act(() => reopen({ data: { runId: run.runId } }), 'pay.reopened')}>{t('pa.edit')}</Button>}
            {run.canMarkPaid && run.statement && <MarkAllPaid run={run} people={run.statement.people} />}
            {!frozen && !run.legacy && (
              <Button id="approve" variant="primary" onClick={() => setApproving(true)} disabledReason={approveReason}>
                {t('pay.review')}
              </Button>
            )}
          </div>
        }
      />
      {run.payment && <PaymentDays run={run} />}
      {run.legacy && <p className="notice notice-info" style={{ margin: 0 }}>{t('pm.legacy')}</p>}
      {frozen && run.status === 'paid' && <p className="notice notice-info" style={{ margin: 0 }}>{t('pay.lockedNote')}</p>}
      {frozen && run.liveDiffersCents !== 0 && (
        <p className="notice" role="alert" style={{ margin: 0 }}><WarningDiamond size={22} />{t('pay.liveDiffers', { amount: f.money(run.liveDiffersCents) })}</p>
      )}
      {noRate && <p className="notice" style={{ margin: 0 }}><WarningDiamond size={22} />{t('pay.noRateNote', { client: opName(run.operation) })}</p>}
      {run.statement ? <PaymentPeople run={run} statement={run.statement} /> : <>
      <Panel>
        <Figures items={[
          { label: t('pay.drivers'), value: f.number(run.totals.drivers) },
          { label: t('pay.routeDays'), value: f.number(run.totals.routeDays) },
          { label: t(tforce ? 'pay.pieces' : 'pay.packages'), value: f.number(run.totals.packages) },
          ...(tforce ? [] : [{ label: t('pay.bonuses'), value: f.money(run.totals.bonusCents) }]),
          { label: t('pay.toPay'), value: money(run.totals.payCents), note: noRate ? t('pay.noRate') : undefined },
          ...(run.showMoney ? [{ label: t('pay.profit'), value: money(run.totals.profitCents) }] : []),
        ]} />
      </Panel>
      <Panel title={t('pay.drivers')} id="lines">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('hs.driver')}</th><th scope="col" className="r">{t('pay.routeDays')}</th><th scope="col" className="r">{t(tforce ? 'pay.pieces' : 'pay.packages')}</th>
                {!tforce && <><th scope="col" className="r">{t('pay.stops')}</th><th scope="col" className="r">{t('pay.bonuses')}</th></>}<th scope="col" className="r">{t('pay.pay')}</th>
                {run.showMoney && <th scope="col" className="r">{t('pay.margin')}</th>}
              </tr>
            </thead>
            <tbody>
              {run.lines.map((l) => (
                <tr key={l.key}>
                  <td>
                    <strong>{l.name}</strong>{l.contractor ? <> <Pill tone="contractor">{t('pill.contractor')}</Pill></> : !tforce && <span className="sub">{l.code}</span>}
                  </td>
                  <td className="r num">{l.routeDays}</td><td className="r num">{f.number(l.packages)}</td>
                  {!tforce && <><td className="r num">{l.stops}</td><td className="r num">{f.money(l.bonusCents)}</td></>}
                  <td className="r num"><strong>{money(l.payCents)}</strong></td>
                  {run.showMoney && <td className={`r num${(l.marginCents ?? 0) < 0 ? ' neg' : ''}`}>{money(l.marginCents)}</td>}
                </tr>
              ))}
              <tr className="total-row">
                <td>{t('hs.total')}</td><td className="r num">{run.totals.routeDays}</td><td className="r num">{f.number(run.totals.packages)}</td>
                {!tforce && <><td className="r num">{run.totals.stops}</td><td className="r num">{f.money(run.totals.bonusCents)}</td></>}<td className="r num">{money(run.totals.payCents)}</td>
                {run.showMoney && <td />}
              </tr>
            </tbody>
          </table>
        </div>
      </Panel>
      </>}
      {!run.statement && run.loans.loans.length > 0 && <RunLoans runId={run.runId} data={run.loans} frozen={frozen} />}
      {approving && <ApproveDialog run={run} range={range} onClose={() => setApproving(false)} />}
    </>
  );
}

/** Loans and salary advances: the owner decides how much to take back in this payroll (a deduction). */
function RunLoans({ runId, data, frozen }: { runId: string; data: Awaited<ReturnType<typeof getRunLoans>>; frozen: boolean }) {
  const t = useT();
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const canEdit = data.canDeduct && !frozen;
  const deduct = async (loanId: string) => {
    const cents = parseAmount(amounts[loanId] ?? '');
    if (!cents) return toast(t('error.invalid_amount'));
    const res = await deductFromRun({ data: { loanId, runId, amountCents: cents } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    setAmounts((s) => ({ ...s, [loanId]: '' }));
    await router.invalidate();
    toast(t('pl.deducted', { amount: f.money(cents) }));
  };
  const undo = async (adjustmentId: string) => {
    const res = await undoDeduction({ data: { adjustmentId, runId } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
  };
  return (
    <Panel title={t('pl.title')} id="loans">
      <p className="panel-body muted" style={{ margin: 0 }}>{t(frozen ? 'pl.leadFrozen' : 'pl.lead')}</p>
      <div className="table-wrap">
        <table>
          <thead><tr><th scope="col">{t('hs.driver')}</th><th scope="col">{t('df.kind')}</th><th scope="col" className="r">{t('df.left')}</th><th scope="col">{t('pl.thisRun')}</th></tr></thead>
          <tbody>
            {data.loans.map((l) => (
              <tr key={l.id}>
                <td><strong>{l.name}</strong>{l.note && <span className="sub">{l.note}</span>}</td>
                <td>{t(`df.kind.${l.kind}`)}<span className="sub">{f.date(l.givenOn)} · {f.money(l.amountCents)}</span></td>
                <td className="r num"><strong>{f.money(l.balanceCents)}</strong></td>
                <td>
                  <span className="stack" style={{ gap: 6 }}>
                    {l.thisRun.map((r) => (
                      <span key={r.id} className="row" style={{ gap: 8 }}>
                        <span className="num">−{f.money(r.amountCents)}</span>
                        {canEdit && <Button size="sm" onClick={() => undo(r.id)}>{t('pl.undo')}</Button>}
                      </span>
                    ))}
                    {canEdit && l.balanceCents > 0 && (
                      <span className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'nowrap' }}>
                        <TextField label={t('pl.amountFor', { name: l.name })} inputMode="decimal" placeholder="0.00" className="amount-input"
                          value={amounts[l.id] ?? ''} onChange={(e) => setAmounts((s) => ({ ...s, [l.id]: e.target.value }))} />
                        <Button onClick={() => deduct(l.id)}>{t('pl.deduct')}</Button>
                      </span>
                    )}
                    {!canEdit && l.thisRun.length === 0 && <span className="muted">–</span>}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/** Which days the payment pays, what it leaves out and the approved days from before still unpaid. */
function PaymentDays({ run }: { run: Run }) {
  const t = useT();
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  const p = run.payment!;
  const short = (d: string) => f.date(d, { month: 'short', day: 'numeric' });
  const list = (ds: string[]) => ds.length > 6 ? `${ds.slice(0, 6).map(short).join(', ')}…` : ds.map(short).join(', ');
  const frozen = run.status === 'approved' || run.status === 'paid';
  const toggle = async (on: boolean) => {
    const res = await setEarlier({ data: { runId: run.runId, includesEarlier: on } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    await router.invalidate();
  };
  return (
    <Panel>
      <ul className="checks panel-body" style={{ margin: 0 }}>
        <li>
          {run.paidDays.count
            ? t('pm.pays', { count: run.paidDays.count, range: rangeText({ start: run.paidDays.first!, end: run.paidDays.last! }, t, f) })
            : t('pm.paysNothing')}
        </li>
        {!frozen && p.notApproved.length > 0 && (
          <li><WarningDiamond size={20} />
            <span>{t('pm.notApproved', { count: p.notApproved.length, days: list(p.notApproved) })}{' '}
              <Link to="/reviews/pending" search={{ from: run.period.start, to: run.period.end, client: run.operation } as never}>{t('pm.goReview')}</Link></span>
          </li>
        )}
        {!frozen && p.paidElsewhere.length > 0 && <li className="muted">{t('pm.paidElsewhere', { count: p.paidElsewhere.length, days: list(p.paidElsewhere) })}</li>}
        {!frozen && p.corrections > 0 && <li>{t('pm.corrections', { count: p.corrections })}</li>}
        {!frozen && p.earlier && <li><WarningDiamond size={20} />{t('pm.earlierLeft', { count: p.earlier.count, range: rangeText({ start: p.earlier.first, end: p.earlier.last }, t, f) })}</li>}
      </ul>
      {run.canEdit && (p.includesEarlier || p.earlier) && (
        <div className="panel-body" style={{ paddingTop: 0 }}>
          <CheckField label={t('pm.includeEarlier')} checked={p.includesEarlier} onChange={(e) => void toggle(e.target.checked)} />
        </div>
      )}
    </Panel>
  );
}

function ApproveDialog({ run, range, onClose }: { run: Run; range: string; onClose: () => void }) {
  const t = useT();
  const opName = useClientName();
  const f = useFormat();
  const router = useRouter();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const amount = f.money(run.totals.payCents);
  const submit = async () => {
    setBusy(true);
    try {
      const res = await approve({ data: { runId: run.runId, expectedPayCents: run.totals.payCents } });
      if (!res.ok) { setError(t(`error.${res.code}` as MessageKey)); await router.invalidate(); return; }
      toast(t('ap.approved', { amount }));
      onClose();
      await router.invalidate();
    } catch {
      setError(t('error.generic'));
    } finally {
      setBusy(false);
    }
  };
  const w = run.warnings;
  return (
    <Dialog open onClose={onClose} title={t('ap.title')}
      footer={<>
        <Button onClick={onClose}>{t('ap.goBack')}</Button>
        <Button variant="primary" onClick={submit} disabled={busy}>{t('ap.approve', { amount })}</Button>
      </>}>
      <p className="muted" style={{ margin: 0 }}>{t('pay.runTitle', { operation: opName(run.operation), range })}</p>
      <div className="big-figures">
        <div><div className="figure-label">{t('ap.driversPaid')}</div><div className="figure-value">{run.totals.drivers}</div></div>
        <div><div className="figure-label">{t('ap.bonusesIncluded')}</div><div className="figure-value">{f.money(run.totals.bonusCents)}</div></div>
        <div><div className="figure-label">{t('ap.totalToPay')}</div><div className="figure-value">{amount}</div></div>
      </div>
      <section aria-labelledby="checks-h" className="stack" style={{ gap: 8 }}>
        <h3 id="checks-h" style={{ fontSize: 20 }}>{t('ap.checks')}</h3>
        <ul className="checks">
          <li><span className="check-ok" aria-hidden="true">✓</span>{t('ap.checkDays', { count: run.paidDays.count })}</li>
          <li><span className="check-ok" aria-hidden="true">✓</span>{t('ap.checkRates')}</li>
        </ul>
      </section>
      <section aria-labelledby="worth-h" className="stack" style={{ gap: 8 }}>
        <h3 id="worth-h" style={{ fontSize: 20 }}>{t('ap.worth')}</h3>
        <ul className="checks">
          {w.newDrivers.length > 0 && <li><WarningDiamond size={20} />{t('ap.newDrivers', { names: w.newDrivers.join(', ') })}</li>}
          {w.negativeDays.slice(0, 3).map((d) => (
            <li key={`${d.name}-${d.date}`}><WarningDiamond size={20} />{t('ap.negative', { name: d.name, date: f.date(d.date, { month: 'short', day: 'numeric' }), amount: f.money(d.marginCents) })}</li>
          ))}
          {w.negativeDayCount > 3 && <li><WarningDiamond size={20} />{t('ap.moreNegative', { count: w.negativeDayCount })}</li>}
          {w.newDrivers.length === 0 && w.negativeDayCount === 0 && <li className="muted">{t('ap.nothing')}</li>}
        </ul>
      </section>
      <p className="notice notice-info" style={{ margin: 0 }}>{t('ap.what')}</p>
      {error && <p role="alert" className="field-error" style={{ margin: 0 }}>{error}</p>}
    </Dialog>
  );
}
