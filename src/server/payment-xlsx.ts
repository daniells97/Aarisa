import { translate, type Locale, type MessageKey } from '~/i18n';
import { serviceLabel } from '~/ui/service-label';
import type { paymentStatement } from './payment-statement';
import { xlsx, type Sheet } from './xlsx';

type Statement = Awaited<ReturnType<typeof paymentStatement>>;
type Person = Statement['people'][number];

/**
 * The payment as an Excel file (client request, Dec 16 2026), complete enough for a driver to see why they got
 * that amount: who to pay and how much, then each person's pieces × rate, bonuses with reason, extra jobs,
 * corrections and loans (balance before and after), day by day, and the payment's own data. With one person it
 * is that person's receipt. Driver pay only.
 */
export function paymentWorkbook(s: Statement, locale: Locale, only?: Person) {
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(locale, k, v);
  const $ = (c: number) => c / 100;
  const people = only ? [only] : s.people;
  const method = (m: string | null | undefined) => (m ? t(`ps.method.${m}` as MessageKey) : '');
  const svc = (x: { service: string; serviceEs: string | null; tier?: string | null }) => serviceLabel({ name: x.service, nameEs: x.serviceEs }, locale) + (x.tier ? ` · ${x.tier}` : '');
  const reason = (r: string | null) => (r === 'From the imported file' ? t('pa.reason.file') : r ?? '');
  const kind = (k: string) => t(`pdt.kind.${k}` as MessageKey);
  const sum = (fn: (p: Person) => number) => people.reduce((a, p) => a + fn(p), 0);

  const summary: Sheet = {
    name: t('ps.sheet.summary'),
    header: [t('px.driver'), t('ps.code'), t('pdt.c.days'), t('pdt.c.units'), t('sb.routes'), t('pdt.f.bonus'), t('pdt.f.extras'), t('ps.corrections'),
      t('kpi.earned'), t('kpi.loans'), t('kpi.net'), t('ps.paidOn'), t('ps.method'), t('ps.reference')],
    rows: [
      ...people.map((p) => [p.contractor ? `${p.name} (${t('pdt.contractor')})` : p.name, p.code, p.days, p.pieces, $(p.workCents), $(p.bonusCents), $(p.extraCents), $(p.correctionsCents),
        $(p.earnedCents), p.loansCents ? $(-p.loansCents) : 0, $(p.netCents), p.paid?.at.slice(0, 10) ?? '', method(p.paid?.method), p.paid?.reference ?? '']),
      ...(only ? [] : [[t('px.total'), '', sum((p) => p.days), sum((p) => p.pieces), $(sum((p) => p.workCents)), $(sum((p) => p.bonusCents)), $(sum((p) => p.extraCents)), $(sum((p) => p.correctionsCents)),
        $(sum((p) => p.earnedCents)), $(-sum((p) => p.loansCents)), $(sum((p) => p.netCents)), '', '', '']]),
    ],
  };

  // One block per person: every line that makes their amount, then their subtotal, deductions and net.
  const detailRows: (string | number)[][] = [];
  for (const p of people) {
    for (const l of p.lines) detailRows.push([p.name, t('ps.k.route'), l.date, l.route ?? '', svc(l), l.pieces, $(l.rateCents), $(l.payCents), t(l.ownRate ? 'ps.ownRate' : 'ps.generalRate')]);
    for (const b of p.bonuses) detailRows.push([p.name, t('ps.k.bonus'), b.date, b.route ?? '', '', '', '', $(b.amountCents), reason(b.reason)]);
    for (const x of p.extras) detailRows.push([p.name, t('ps.k.extra'), x.date, '', svc(x), '', '', $(x.payCents), [x.order ? `#${x.order}` : '', x.note ?? ''].filter(Boolean).join(' · ')]);
    for (const c of p.corrections) detailRows.push([p.name, t('ps.k.correction'), c.date ?? '', '', '', '', '', $(c.amountCents), c.reason ?? '']);
    detailRows.push([p.name, t('ps.k.earned'), '', '', '', p.pieces, '', $(p.earnedCents), '']);
    for (const r of p.repayments) detailRows.push([p.name, t('ps.k.loan'), r.givenOn ?? '', '', kind(r.kind), '', '', $(-r.takenCents),
      t('ps.loanLine', { amount: $(r.amountCents).toFixed(2), before: $(r.beforeCents).toFixed(2), after: $(r.afterCents).toFixed(2) }) + (r.note ? ` · ${r.note}` : '')]);
    detailRows.push([p.name, t('ps.k.net'), '', '', '', '', '', $(p.netCents), p.paid ? `${t('ps.paidOn')} ${p.paid.at.slice(0, 10)} · ${method(p.paid.method)}${p.paid.reference ? ` · ${p.paid.reference}` : ''}` : t('ps.notPaidYet')]);
  }
  const detail: Sheet = {
    name: t('ps.sheet.detail'),
    header: [t('px.driver'), t('ps.what'), t('pdt.c.date'), t('pdt.c.route'), t('ps.service'), t('pdt.c.units'), t('ps.rate'), t('pdt.c.amount'), t('ps.detail')],
    rows: detailRows,
  };

  const daily: Sheet = {
    name: t('ps.sheet.daily'),
    header: [t('pdt.c.date'), t('px.driver'), t('pdt.c.route'), t('ps.service'), t('pdt.c.units'), t('ps.rate'), t('pdt.c.amount'), t('ps.rateKind')],
    rows: people.flatMap((p) => p.lines.map((l) => ({ p, l })))
      .sort((a, b) => a.l.date.localeCompare(b.l.date) || a.p.name.localeCompare(b.p.name))
      .map(({ p, l }) => [l.date, p.name, l.route ?? '', svc(l), l.pieces, $(l.rateCents), $(l.payCents), t(l.ownRate ? 'ps.ownRate' : 'ps.generalRate')]),
  };

  const info: Sheet = {
    name: t('ps.sheet.info'),
    header: [t('ps.field'), t('ps.value')],
    rows: [
      [t('pdt.client'), s.operationName], [t('pdt.from'), s.start], [t('pdt.to'), s.end],
      [t('pdt.c.state'), t(s.status === 'paid' ? 'pa.paid' : 'pa.approved')],
      [t('px.approvedBy'), s.approvedBy ?? ''], [t('px.approvedAt'), s.approvedAt?.slice(0, 10) ?? ''], [t('px.paidAt'), s.paidAt?.slice(0, 10) ?? ''],
      [t('ps.people'), people.length], [t('kpi.earned'), $(sum((p) => p.earnedCents))], [t('kpi.loans'), $(-sum((p) => p.loansCents))], [t('kpi.net'), $(sum((p) => p.netCents))],
    ],
  };
  const file = xlsx(only ? [detail, summary, info] : [summary, detail, daily, info]);
  const base = only ? `${t('ps.receiptFile')}-${only.name.replace(/[^\p{L}\p{N}]+/gu, '-')}` : t('ps.file');
  return { file, fileName: `${base}-${s.operation}-${s.start}_${s.end}.xlsx` };
}
