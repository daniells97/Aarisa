import { useRef, useState, type ReactNode } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useT, type MessageKey } from '~/i18n';
import { uploadTforceReport } from '~/server/tforce-fns';
import { uploadHovershipReport } from '~/server/hovership-fns';
import type { ImportOutcome, RepeatPreview } from '~/server/imports';
import { Button } from './Button';
import { Icon } from './icons';
import { ImportNotice, ReadingSteps } from './ImportStates';
import { RepeatDialog } from './RepeatDialog';
import { WarningDiamond } from './WarningDiamond';
import { useFormat } from './format';
import { useToast } from './Toast';
import { REPORT_ACCEPT, readReportFile } from './reportFile';

type File_ = { fileName: string; text: string; xlsx?: boolean };

/**
 * "Upload a report" for any client, wherever the review is open (client request, Dec 9 2026: the dates view keeps
 * the week view's structure and its upload button). The file says its own dates, so the same upload works from a
 * week or from any dates: reading steps, a changed layout, a failed file and "already uploaded" as in the week.
 */
export function useReportUpload({ operation, name, kind }: { operation: string; name: string; kind: 'daily_list' | 'report_code' }) {
  const t = useT();
  const f = useFormat();
  const toast = useToast();
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [pending, setPending] = useState<File_ | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [repeat, setRepeat] = useState<{ preview: RepeatPreview; file: File_; columnOverride?: Record<string, string> } | null>(null);

  const send = async (file: File_, columnOverride?: Record<string, string>, again?: 'replace' | 'new_only') => {
    setError(null); setOutcome(null); setReading(file.fileName);
    try {
      const data = { ...file, columnOverride, operation, repeat: again };
      const res = kind === 'daily_list' ? await uploadTforceReport({ data }) : await uploadHovershipReport({ data });
      if (!res.ok) return setError(t(`error.${res.code}` as MessageKey));
      if (res.value.status === 'repeated') return setRepeat({ preview: res.value, file, columnOverride });
      if ((res.value.status === 'done' || res.value.status === 'partial') && res.value.replaced?.dates.length) toast(t('rep.replaced', { count: res.value.replaced.dates.length }));
      setOutcome(res.value);
      setPending(res.value.status === 'layout_changed' ? file : null);
      if (res.value.status === 'done' || res.value.status === 'partial') {
        toast(t('imp.imported', { rows: res.value.rows }));
        if (res.value.clientAmountCents != null) toast(t('imp.clientAmount', { amount: f.money(res.value.clientAmountCents) }));
      }
      await router.invalidate();
    } catch {
      setError(t('error.generic'));
    } finally { setReading(null); }
  };
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 5_000_000) return setError(t('error.file_too_big'));
    const read = await readReportFile(file);
    if (!read) return setError(t('error.not_csv'));
    await send(read);
  };
  const button = (label: MessageKey = 'wk.upload', primary = false): ReactNode => (
    <Button variant={primary ? 'primary' : 'secondary'} onClick={() => input.current?.click()} disabled={reading != null}>
      <Icon name="upload" width={18} height={18} />{t(label)}
    </Button>
  );
  const view: ReactNode = (
    <>
      <input ref={input} type="file" accept={REPORT_ACCEPT} hidden onChange={onFile} aria-label={t('wk.upload')} />
      {error && <p role="alert" className="notice" style={{ margin: 0 }}><WarningDiamond size={22} />{error}</p>}
      {repeat && <RepeatDialog preview={repeat.preview} client={name} byRoute={kind === 'daily_list'} onClose={() => setRepeat(null)}
        onChoose={(again) => { const r = repeat; setRepeat(null); void send(r.file, r.columnOverride, again); }} />}
      {reading ? <ReadingSteps fileName={reading} />
        : outcome?.status === 'layout_changed' ? (
          <ImportNotice title={t('imp.layoutTitle')} actions={<>
            {outcome.suggestions.filter((s) => s.header).map((s) => (
              <Button key={s.field} variant="primary" onClick={() => pending && send(pending, { [s.field]: s.header! })}>{t('imp.useColumn', { header: s.header! })}</Button>
            ))}
            {button('hs.uploadOther')}
          </>}>
            {outcome.suggestions.map((s) => (
              <p key={s.field} style={{ margin: 0 }}>{t('imp.layoutMissing', { column: s.column })} {s.header ? t('imp.layoutSuggest', { header: s.header }) : t('imp.layoutNoSuggest')}</p>
            ))}
            <p className="muted" style={{ margin: 0 }}>{t('imp.nothingSaved')}</p>
          </ImportNotice>
        ) : outcome?.status === 'failed' ? (
          <ImportNotice title={t(`imp.failed.${outcome.reason}`, { dates: (outcome.dates ?? []).map((d) => f.date(d, { month: 'short', day: 'numeric' })).join(', ') })} actions={button('hs.uploadOther')} />
        ) : null}
    </>
  );
  return { button, view };
}
