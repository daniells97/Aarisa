import { useEffect, useState } from 'react';
import { browserSupportsWebAuthn, platformAuthenticatorIsAvailable, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useT, type MessageKey } from '~/i18n';
import { useFormat } from './format';
import { myPasskeyList, passkeyRegisterFinish, passkeyRegisterStart, passkeySignIn, passkeySignInStart, removeMyPasskey } from '~/server/passkey-fns';
import { Button } from './Button';
import { Sheet } from './Dialog';
import { Icon } from './icons';
import { useToast } from './Toast';

// Fingerprint / face sign-in (passkeys). This phone remembers that it has one, to offer it first on the sign-in page.
const ON = 'aarisa_pk_on';
const LATER = 'aarisa_pk_later';
const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string | null) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } },
};

/** A timestamp (Date or text, as the server sends it) to its calendar day. */
const day = (v: Date | string) => new Date(v).toISOString().slice(0, 10);

function deviceLabel() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  return null;
}

/** Whether this device can use its fingerprint or face (null while checking). */
function usePlatformPasskey() {
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    if (!browserSupportsWebAuthn()) { setOk(false); return; }
    platformAuthenticatorIsAvailable().then(setOk, () => setOk(false));
  }, []);
  return ok;
}

/** Cancelled by the person (closed the fingerprint prompt): say nothing. */
const cancelled = (e: unknown) => e instanceof Error && (e.name === 'NotAllowedError' || e.name === 'AbortError');

function useTurnOn(onDone?: () => void) {
  const t = useT();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const turnOn = async () => {
    setBusy(true);
    try {
      const start = await passkeyRegisterStart();
      if (!start.ok) return toast(t(`error.${start.code}` as MessageKey));
      const answer = await startRegistration({ optionsJSON: JSON.parse(start.value) });
      const res = await passkeyRegisterFinish({ data: { response: JSON.stringify(answer), deviceLabel: deviceLabel() } });
      if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
      store.set(ON, '1');
      toast(t('pk.on'));
      onDone?.();
    } catch (e) {
      if (e instanceof Error && e.name === 'InvalidStateError') { store.set(ON, '1'); toast(t('pk.already')); onDone?.(); return; }
      if (!cancelled(e)) toast(t('error.passkey_failed'));
    } finally {
      setBusy(false);
    }
  };
  return { turnOn, busy };
}

/** After signing in on a phone: offer once to use the fingerprint next time. */
export function PasskeyPrompt() {
  const t = useT();
  const able = usePlatformPasskey();
  const [hidden, setHidden] = useState(true);
  useEffect(() => { setHidden(store.get(ON) === '1' || store.get(LATER) === '1'); }, []);
  const { turnOn, busy } = useTurnOn(() => setHidden(true));
  if (!able || hidden) return null;
  return (
    <div className="notice notice-info pk-prompt" role="region" aria-label={t('pk.promptTitle')}>
      <Icon name="fingerprint" width={22} height={22} aria-hidden="true" />
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <span><strong>{t('pk.promptTitle')}</strong> {t('pk.promptText')}</span>
        <span className="row" style={{ gap: 8 }}>
          <Button variant="primary" size="sm" onClick={turnOn} disabled={busy}>{t('pk.turnOn')}</Button>
          <Button size="sm" onClick={() => { store.set(LATER, '1'); setHidden(true); }}>{t('pk.later')}</Button>
        </span>
      </div>
    </div>
  );
}

/** Menu item: the person's devices with fingerprint sign-in, add this one, take one off. */
export function PasskeyMenuItem() {
  const t = useT();
  const f = useFormat();
  const toast = useToast();
  const able = usePlatformPasskey();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Awaited<ReturnType<typeof myPasskeyList>> | null>(null);
  const load = () => myPasskeyList().then(setList, () => setList([]));
  const { turnOn, busy } = useTurnOn(load);
  useEffect(() => { if (open) void load(); }, [open]);
  const remove = async (id: string) => {
    const res = await removeMyPasskey({ data: { id } });
    if (!res.ok) return toast(t(`error.${res.code}` as MessageKey));
    store.set(ON, null);
    toast(t('pk.removed'));
    await load();
  };
  return (
    <>
      <button type="button" className="pk-menu-item" onClick={() => setOpen(true)}><Icon name="fingerprint" />{t('pk.menu')}</button>
      {open && (
        <Sheet open onClose={() => setOpen(false)} title={t('pk.menu')}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <p className="muted" style={{ margin: 0 }}>{t('pk.explain')}</p>
            {list === null ? <p className="muted">…</p> : list.length === 0 ? <p style={{ margin: 0 }}>{t('pk.none')}</p> : (
              <ul className="pk-list">
                {list.map((k) => (
                  <li key={k.id}>
                    <span>
                      <strong>{k.deviceLabel ?? t('pk.device')}</strong>
                      <span className="muted" style={{ display: 'block', fontSize: 14 }}>
                        {t('pk.added', { date: f.date(day(k.createdAt), { month: 'short', day: 'numeric', year: 'numeric' }) })}
                        {k.lastUsedAt && ` · ${t('pk.used', { date: f.date(day(k.lastUsedAt), { month: 'short', day: 'numeric' }) })}`}
                      </span>
                    </span>
                    <Button size="sm" onClick={() => remove(k.id)}>{t('pk.remove')}</Button>
                  </li>
                ))}
              </ul>
            )}
            {able ? <Button variant="primary" onClick={turnOn} disabled={busy}>{t('pk.turnOnHere')}</Button>
              : able === false && <p className="muted" style={{ margin: 0 }}>{t('pk.notHere')}</p>}
          </div>
        </Sheet>
      )}
    </>
  );
}

/** Sign-in page: "Sign in with fingerprint", first when this phone has one. */
export function PasskeySignInButton({ returnTo, remember }: { returnTo?: string; remember?: boolean }) {
  const t = useT();
  const [able, setAble] = useState(false);
  const [first, setFirst] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setAble(browserSupportsWebAuthn()); setFirst(store.get(ON) === '1'); }, []);
  if (!able) return null;
  const signIn = async () => {
    setBusy(true); setError(null);
    try {
      const start = JSON.parse(await passkeySignInStart());
      const answer = await startAuthentication({ optionsJSON: start });
      const res = await passkeySignIn({ data: { response: JSON.stringify(answer), remember } });
      if (!res.ok) {
        if (res.code === 'passkey_unknown') store.set(ON, null);
        setError(t(`error.${res.code}` as MessageKey));
        return;
      }
      store.set(ON, '1');
      window.location.assign(returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/');
    } catch (e) {
      if (!cancelled(e)) setError(t('error.passkey_failed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button variant={first ? 'primary' : 'secondary'} size="lg" onClick={signIn} disabled={busy} className="pk-signin" style={first ? { order: -1 } : undefined}>
        <Icon name="fingerprint" width={20} height={20} aria-hidden="true" />{t('pk.signIn')}
      </Button>
      {error && <p className="notice" role="alert" style={{ margin: 0 }}>{error}</p>}
    </>
  );
}
