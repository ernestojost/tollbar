import type { Finding } from '../types.ts';
import { clip, ruleFinding, type Rule } from './common.ts';
import { L, m as msg, t, type Msg } from '../i18n.ts';

interface SecretPattern {
  name: Msg;
  re: RegExp;
  generic?: boolean;
}

export const SECRET_PATTERNS: SecretPattern[] = [
  { name: L('clave de Anthropic', 'Anthropic key'), re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: L('clave de OpenAI', 'OpenAI key'), re: /\bsk-(?:proj-|svcacct-)?(?!ant-)[A-Za-z0-9_-]{32,}/ },
  { name: L('clave de AWS', 'AWS key'), re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: L('token de GitHub', 'GitHub token'), re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { name: L('clave secreta de Stripe', 'Stripe secret key'), re: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/ },
  { name: L('clave de Google', 'Google API key'), re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: L('token de bot de Telegram', 'Telegram bot token'), re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/ },
  { name: L('token de Slack', 'Slack token'), re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  // The rest of the line goes too: a key kept in JSON has its whole body after the header, with \n escapes.
  { name: L('clave privada', 'private key'), re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[^\n]*/ },
  {
    name: L('contraseña o clave escrita en el código', 'password or key written in the code'),
    generic: true,
    re: /(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|db[_-]?pass(?:word)?)["']?\s*(?:=>|[:=])\s*["']([^"'\s]{8,})["']/i,
  },
];

const PLACEHOLDER =
  /(your|tu[_-]?|xxx|example|ejemplo|changeme|cambiar|dummy|placeholder|test|fake|\*{3}|<[^>]*>|\$\{|%s|process\.env|getenv|env\(|os\.environ|import\.meta\.env)/i;

/**
 * Masked but not reported (as findings they would be noisy):
 * - a line that is only base64, like the body of a private key (tollbar masks one line at a time, so
 *   the header and the body are never seen together);
 * - NAME=value or NAME: value, quoted or not, at the start of a line, where NAME is in capitals and says
 *   it is a secret (.env-style files, docker-compose, shell scripts, Dockerfile ENV, Python settings);
 * - PHP's define('DB_PASSWORD', '...'), as in wp-config.php.
 */
const BASE64_LINE = /^(\s*["'`]?)([A-Za-z0-9+/]{40,}={0,2})(["'`]?[\s,;+\\]*)$/gm;
const ENV_SECRET =
  /^(\s*(?:-\s*)?(?:export\s+|ENV\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH_?KEY|CLIENT_?SECRET|DB_?PASS)[A-Z0-9_]*\s*[=:]\s*["']?)([^\s"'#$][^\s"'#]{5,})/gm;
const DEFINE_SECRET = /(define\(\s*['"][A-Z0-9_]*(?:PASSWORD|KEY|SALT|SECRET|TOKEN)[A-Z0-9_]*['"]\s*,\s*['"])([^'"]{6,})(['"])/g;

/** Replaces anything that looks like a secret, so it is never sent to the AI or printed. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const p of SECRET_PATTERNS) {
    const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g');
    out = out.replace(re, (match: string, group?: string) => {
      if (p.generic) {
        if (!group || PLACEHOLDER.test(group)) return match;
        return match.replace(group, '[REDACTED]');
      }
      return '[REDACTED]';
    });
  }
  out = out.replace(BASE64_LINE, (match, pre: string, body: string, post: string) =>
    /\d/.test(body) && /[a-z]/.test(body) && /[A-Z]/.test(body) ? `${pre}[REDACTED]${post}` : match,
  );
  out = out.replace(ENV_SECRET, (match, pre: string, value: string) =>
    // a number (MAX_TOKENS=4096), a placeholder, or code (get_secret(), settings.SECRET) stays
    /^\d+$/.test(value) || PLACEHOLDER.test(value) || /[()[\]]/.test(value) || /^[A-Za-z_]\w*(\.\w+)+$/.test(value)
      ? match
      : `${pre}[REDACTED]`,
  );
  out = out.replace(DEFINE_SECRET, (match, pre: string, value: string, post: string) =>
    PLACEHOLDER.test(value) ? match : `${pre}[REDACTED]${post}`,
  );
  return out;
}

function mask(line: string): string {
  return clip(redactSecrets(line));
}

export const secretsRule: Rule = {
  id: 'secret',
  check(file) {
    const out: Finding[] = [];
    if (/\.(example|sample|template|dist)$/i.test(file.path)) return out;
    for (const l of file.added) {
      for (const p of SECRET_PATTERNS) {
        const m = p.re.exec(l.text);
        if (!m) continue;
        if (p.generic && (!m[1] || PLACEHOLDER.test(m[1]) || PLACEHOLDER.test(l.text))) continue;
        out.push(
          ruleFinding({
            rule: 'secret',
            file: file.path,
            line: l.n,
            severity: p.generic ? 'major' : 'critical',
            category: 'security',
            title: t(`Hay un secreto en el código (${msg(p.name)})`, `Secret in the code (${msg(p.name)})`),
            explanation: L('Cualquiera que vea el repositorio (o una copia, o el historial de git) puede usarla. Aunque la borres después, queda en el historial.', 'Anyone who sees the repository (or a copy, or the git history) can use it. Even if you delete it later, it stays in the history.'),
            fix: L('Sacala del código, leela de una variable de entorno o de un archivo .env que no se suba, y generá una clave nueva porque esta ya se expuso.', 'Take it out of the code, read it from an environment variable or a .env file that isn\'t committed, and generate a new key because this one is already exposed.'),
            evidence: mask(l.text),
          }),
        );
        break;
      }
      if (out.length >= 5) break;
    }
    return out;
  },
};
