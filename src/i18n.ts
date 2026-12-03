/**
 * tollbar speaks Spanish and English. The language comes from (in order) TOLLBAR_LANG, the
 * `language` setting in .tollbar.yml, and the system locale; anything that isn't Spanish is English.
 */
export type Lang = 'es' | 'en';

/** A message in both languages, resolved when it is shown. */
export type Msg = string | { es: string; en: string };

export function L(es: string, en: string): Msg {
  return { es, en };
}

export function systemLang(): Lang {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    return /^es\b/i.test(locale) ? 'es' : 'en';
  } catch {
    return 'en';
  }
}

function envLang(): Lang | undefined {
  const v = process.env.TOLLBAR_LANG?.toLowerCase();
  return v?.startsWith('es') ? 'es' : v?.startsWith('en') ? 'en' : undefined;
}

let current: Lang = envLang() ?? systemLang();

/** The language the AI should answer in, as configured (may be other than es/en, e.g. "pt"). */
export function resolveLanguage(configured: unknown): string {
  return envLang() ?? (typeof configured === 'string' && configured.trim() ? configured.trim().toLowerCase() : systemLang());
}

/** Sets the interface language from a configured language code; codes other than es/en fall back to English. */
export function setLang(code: string): void {
  current = envLang() ?? (code.toLowerCase().startsWith('es') ? 'es' : 'en');
}

export function lang(): Lang {
  return current;
}

export function t(es: string, en: string): string {
  return current === 'es' ? es : en;
}

export function m(msg: Msg | undefined): string {
  if (msg === undefined) return '';
  return typeof msg === 'string' ? msg : msg[current];
}
