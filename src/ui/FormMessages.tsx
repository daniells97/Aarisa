import { useEffect } from 'react';
import { useT } from '~/i18n';

/**
 * The browser's own "fill in this field" bubbles come in the phone's language, not the app's (Dec 9 2026 phone
 * review: an English bubble on a Spanish screen). This puts the app's words in them for every form, and clears the
 * message as soon as the person types or picks something.
 */
export function FormMessages() {
  const t = useT();
  useEffect(() => {
    const onInvalid = (e: Event) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
      if (!('setCustomValidity' in el)) return;
      const v = el.validity;
      if (v.customError && el.dataset.appMsg !== '1') return; // a message the form set itself
      const msg = v.valueMissing ? t(el.tagName === 'SELECT' || (el as HTMLInputElement).type === 'radio' ? 'form.choose' : 'form.required') : t('form.invalid');
      el.dataset.appMsg = '1';
      el.setCustomValidity(msg);
    };
    const onChange = (e: Event) => {
      const el = e.target as HTMLInputElement;
      if (el?.dataset?.appMsg === '1') { el.setCustomValidity(''); delete el.dataset.appMsg; }
    };
    // Before any tap or key (which may submit), drop our messages so the browser checks each field afresh: a value
    // set by code (an AI suggestion, a preset) fires no input event and would otherwise stay "invalid".
    const reset = () => document.querySelectorAll<HTMLInputElement>('[data-app-msg="1"]').forEach((el) => { el.setCustomValidity(''); delete el.dataset.appMsg; });
    document.addEventListener('pointerdown', reset, true);
    document.addEventListener('keydown', reset, true);
    document.addEventListener('invalid', onInvalid, true);
    document.addEventListener('input', onChange, true);
    document.addEventListener('change', onChange, true);
    return () => {
      document.removeEventListener('pointerdown', reset, true);
      document.removeEventListener('keydown', reset, true);
      document.removeEventListener('invalid', onInvalid, true);
      document.removeEventListener('input', onChange, true);
      document.removeEventListener('change', onChange, true);
    };
  }, [t]);
  return null;
}
