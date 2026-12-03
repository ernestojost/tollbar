/**
 * tollbar's output is in English. The Spanish strings stay in the code and TOLLBAR_LANG=es still
 * switches to them (the test suite uses it), but it isn't a documented option: neither the system
 * locale nor the `language` setting changes the output language any more.
 */
export type Lang = 'es' | 'en';

/** A message in both languages, resolved when it is shown. */
export type Msg = string | { es: string; en: string };

export function L(es: string, en: string): Msg {
  return { es, en };
}

export function systemLang(): Lang {
  return 'en';
}

function envLang(): Lang | undefined {
  const v = process.env.TOLLBAR_LANG?.toLowerCase();
  return v?.startsWith('es') ? 'es' : v?.startsWith('en') ? 'en' : undefined;
}

let current: Lang = envLang() ?? 'en';

/** The language the AI answers in: English (TOLLBAR_LANG=es only for the test suite). */
export function resolveLanguage(_configured?: unknown): string {
  return envLang() ?? 'en';
}

/** Kept for callers that pass a configured language: the output stays English. */
export function setLang(_code?: string): void {
  current = envLang() ?? 'en';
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
