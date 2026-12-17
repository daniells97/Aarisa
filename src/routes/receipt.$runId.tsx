import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { useLocale, useT, type MessageKey } from '~/i18n';
import { getPaymentStatement } from '~/server/payroll-fns';
import { BrandLogo, buttonClass, useFormat } from '~/ui';
import { serviceLabel } from '~/ui/service-label';
import { bonusReasonText } from '~/ui/PayrollActions';

// One person's receipt for an approved payment (client request, Dec 16 2026): a clean page to print or save as PDF
// and send to that driver, with every line that makes their amount. Nobody else's pay is on it.
export const Route = createFileRoute('/receipt/$runId')({
  validateSearch: z.object({ person: z.string() }),
  beforeLoad: ({ context, location }) => {
    if (!context.session.user) throw redirect({ to: '/login', search: { returnTo: location.href } as never });
  },
  loaderDeps: ({ search }) => ({ person: search.person }),
  loader: async ({ params }) => getPaymentStatement({ data: { runId: params.runId } }),
  component: Receipt,
});

function Receipt() {
  const t = useT();
  const f = useFormat();
  const locale = useLocale();
  const s = Route.useLoaderData();
  const { person } = Route.useSearch();
  const p = s.people.find((x) => x.key === person);
  const day = (d: string) => f.date(d, { weekday: 'short', day: 'numeric', month: 'short' });
  const long = (d: string) => f.date(d, { day: 'numeric', month: 'long', year: 'numeric' });
  if (!p) return <main className="receipt"><p>{t('error.not_found')}</p></main>;
  const svc = (x: { service: string; serviceEs: string | null; tier?: string | null }) => serviceLabel({ name: x.service, nameEs: x.serviceEs }, locale) + (x.tier ? ` · ${x.tier}` : '');
  return (
    <main className="receipt">
      <div className="receipt-tools no-print">
        <button type="button" className={buttonClass('primary')} onClick={() => window.print()}>{t('rc.print')}</button>
        <a className={buttonClass('secondary')} href={`/payroll-export/${s.runId}?person=${encodeURIComponent(p.key)}`} download>{t('rc.excel')}</a>
      </div>
      <header className="receipt-head">
        <BrandLogo height={44} />
        <div>
          <h1>{t('rc.title')}</h1>
          <p>{s.operationName} · {long(s.start)} – {long(s.end)}</p>
        </div>
      </header>
      <section className="receipt-who">
        <strong>{p.name}</strong>{p.code && <span> · {p.code}</span>}
        <span className="receipt-net">{t('kpi.net')}: <strong className="num">{f.money(p.netCents)}</strong></span>
      </section>

      <h2>{t('rc.work')}</h2>
      <table>
        <thead><tr><th>{t('pdt.c.date')}</th><th>{t('pdt.c.route')}</th><th>{t('ps.service')}</th><th className="r">{t('pdt.c.units')}</th><th className="r">{t('ps.rate')}</th><th className="r">{t('pdt.c.amount')}</th></tr></thead>
        <tbody>{p.lines.map((l, i) => (
          <tr key={i}><td>{day(l.date)}</td><td>{l.route ?? '–'}</td><td>{svc(l)}{l.ownRate && <span className="sub">{t('ps.ownRate')}</span>}</td>
            <td className="r num">{f.number(l.pieces)}</td><td className="r num">{f.money(l.rateCents)}</td><td className="r num">{f.money(l.payCents)}</td></tr>
        ))}</tbody>
        <tfoot><tr><th colSpan={3}>{t('sb.routes')}</th><td className="r num">{f.number(p.pieces)}</td><td /><td className="r num">{f.money(p.workCents)}</td></tr></tfoot>
      </table>

      {p.bonuses.length > 0 && <>
        <h2>{t('pdt.f.bonus')}</h2>
        <table><tbody>{p.bonuses.map((b, i) => (
          <tr key={i}><td>{day(b.date)}</td><td>{b.route ?? ''}</td><td>{bonusReasonText(t, b.reason) ?? '–'}</td><td className="r num">{f.money(b.amountCents)}</td></tr>
        ))}</tbody></table>
      </>}
      {p.extras.length > 0 && <>
        <h2>{t('pdt.extras')}</h2>
        <table><tbody>{p.extras.map((x, i) => (
          <tr key={i}><td>{day(x.date)}</td><td>{svc(x)}{x.order && ` #${x.order}`}{x.note && <span className="sub">{x.note}</span>}</td><td className="r num">{f.money(x.payCents)}</td></tr>
        ))}</tbody></table>
      </>}
      {p.corrections.length > 0 && <>
        <h2>{t('ps.corrections')}</h2>
        <table><tbody>{p.corrections.map((c, i) => (
          <tr key={i}><td>{c.date ? day(c.date) : ''}</td><td>{c.reason ?? '–'}</td><td className="r num">{f.money(c.amountCents)}</td></tr>
        ))}</tbody></table>
      </>}

      <dl className="receipt-sum">
        <div><dt>{t('kpi.earned')}</dt><dd className="num">{f.money(p.earnedCents)}</dd></div>
        {p.repayments.map((r, i) => (
          <div key={i}><dt>{t(`pdt.kind.${r.kind}` as MessageKey)}{r.givenOn && ` · ${f.date(r.givenOn, { day: 'numeric', month: 'short' })}`}
            <span className="sub">{t('rc.loanLine', { before: f.money(r.beforeCents), after: f.money(r.afterCents) })}</span></dt>
            <dd className="num">{f.money(-r.takenCents)}</dd></div>
        ))}
        <div className="strong"><dt>{t('kpi.net')}</dt><dd className="num">{f.money(p.netCents)}</dd></div>
      </dl>
      <p className="receipt-foot">{p.paid
        ? t('rc.paid', { when: long(p.paid.at.slice(0, 10)), how: p.paid.method ? t(`ps.method.${p.paid.method}` as MessageKey) : '' }) + (p.paid.reference ? ` · ${p.paid.reference}` : '')
        : t('ps.notPaidYet')}</p>
    </main>
  );
}
