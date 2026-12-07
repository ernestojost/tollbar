import type { Config } from './config.ts';
import { t } from './i18n.ts';

export function host(url: string | undefined): string {
  try {
    return new URL(url ?? '').host;
  } catch {
    return url ?? '?';
  }
}

/** Where the code goes with this AI setup, in plain words ('' when there is no AI). */
export function destination(cfg: Config): string {
  const ai = cfg.ai;
  switch (ai.provider) {
    case 'none':
      return '';
    case 'claude-cli':
      return t('Claude Code, con la cuenta en la que esté logueado (o el gateway de tu empresa)', "Claude Code, with whatever account it's logged into (or your company's gateway)");
    case 'cli':
      return t(`el comando "${ai.command}"`, `the command "${ai.command}"`);
    case 'ollama': {
      const h = host(ai.baseUrl);
      return /^(localhost|127\.|\[::1\])/.test(h) ? t('tu máquina (Ollama)', 'your machine (Ollama)') : h;
    }
    case 'anthropic':
      return ai.baseUrl ? host(ai.baseUrl) : 'api.anthropic.com';
    default:
      return host(ai.baseUrl);
  }
}
