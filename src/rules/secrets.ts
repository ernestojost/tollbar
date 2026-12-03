import type { Finding } from '../types.ts';
import { clip, ruleFinding, type Rule } from './common.ts';

interface SecretPattern {
  name: string;
  re: RegExp;
  generic?: boolean;
}

export const SECRET_PATTERNS: SecretPattern[] = [
  { name: 'clave de Anthropic', re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'clave de OpenAI', re: /\bsk-(?:proj-|svcacct-)?(?!ant-)[A-Za-z0-9_-]{32,}/ },
  { name: 'clave de AWS', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'token de GitHub', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { name: 'clave secreta de Stripe', re: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/ },
  { name: 'clave de Google', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'token de bot de Telegram', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/ },
  { name: 'token de Slack', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'clave privada', re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  {
    name: 'contraseña o clave escrita en el código',
    generic: true,
    re: /(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|db[_-]?pass(?:word)?)["']?\s*(?:=>|[:=])\s*["']([^"'\s]{8,})["']/i,
  },
];

const PLACEHOLDER =
  /(your|tu[_-]?|xxx|example|ejemplo|changeme|cambiar|dummy|placeholder|test|fake|\*{3}|<[^>]*>|\$\{|%s|process\.env|getenv|env\(|os\.environ|import\.meta\.env)/i;

/** Replaces anything that looks like a secret, so it is never sent to the AI or printed. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const p of SECRET_PATTERNS) {
    const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g');
    out = out.replace(re, (match: string, group?: string) => {
      if (p.generic) {
        if (!group || PLACEHOLDER.test(group)) return match;
        return match.replace(group, '[SECRETO-OCULTO]');
      }
      return '[SECRETO-OCULTO]';
    });
  }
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
            title: `Hay una ${p.name} escrita en el código`,
            explanation:
              'Cualquiera que vea el repositorio (o una copia, o el historial de git) puede usarla. Aunque la borres después, queda en el historial.',
            fix: 'Sacala del código, leela de una variable de entorno o de un archivo .env que no se suba, y generá una clave nueva porque esta ya se expuso.',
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
