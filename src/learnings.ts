import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { matchesAny } from './diff.ts';
import type { Finding } from './types.ts';
import { t } from './i18n.ts';

/**
 * Learnings live in a Markdown file in the repo (default .tollbar/learnings.md): visible, versioned and
 * easy to revert. Two kinds of entries are understood without AI:
 *   - `... <!-- fp:abc123def456 -->`          this exact finding is not a problem
 *   - "ignorar regla `debug-print` en `tools/**`"   a rule does not apply to some paths (or anywhere)
 * The whole file is also given to the AI as context.
 */

export interface Learnings {
  fingerprints: Set<string>;
  rules: Array<{ rule: string; glob?: string }>;
  text: string;
}

function header(): string {
  return t(
    '# Aprendizajes de tollbar\n\nFalsas alarmas que tollbar no tiene que volver a marcar. Se leen en cada revisión: podés editarlas o borrarlas a mano.\n',
    "# tollbar learnings\n\nFalse alarms tollbar must not flag again. They're read on every review: edit or delete them by hand.\n",
  );
}

export function parseLearnings(text: string): Learnings {
  const fingerprints = new Set<string>();
  for (const m of text.matchAll(/<!--\s*fp:([0-9a-f]{12})\s*-->/g)) fingerprints.add(m[1]);
  const rules: Learnings['rules'] = [];
  for (const m of text.matchAll(/(?:ignorar (?:la )?regla|ignore (?:the )?rule) `([\w-]+)`(?: (?:en|in) `([^`]+)`)?/gi)) rules.push({ rule: m[1], glob: m[2] });
  return { fingerprints, rules, text };
}

export function loadLearnings(root: string, file: string): Learnings {
  const p = resolve(root, file);
  return parseLearnings(existsSync(p) ? readFileSync(p, 'utf8') : '');
}

export function isSuppressed(f: Finding, l: Learnings): boolean {
  if (l.fingerprints.has(f.id)) return true;
  return l.rules.some((r) => r.rule === f.rule && (!r.glob || matchesAny(f.file, [r.glob])));
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function findingEntry(f: Finding, reason: string, who?: string): string {
  const by = who ? ` (${who})` : '';
  return `- ${f.file ? `\`${f.file}\`` : t('(pedido)', '(request)')}: "${oneLine(f.title)}". ${oneLine(reason) || t('No es un problema.', 'Not a problem.')}${by} <!-- fp:${f.id} -->`;
}

export function ruleEntry(rule: string, glob: string | undefined, reason: string): string {
  return t(
    `- ignorar regla \`${rule}\`${glob ? ` en \`${glob}\`` : ''}: ${oneLine(reason) || 'no aplica en este proyecto.'}`,
    `- ignore rule \`${rule}\`${glob ? ` in \`${glob}\`` : ''}: ${oneLine(reason) || 'does not apply to this project.'}`,
  );
}

/** Returns the new file content with the entry appended (creating the header if needed). */
export function appendEntry(current: string, entry: string): string {
  const base = current.trim() ? current.replace(/\s*$/, '\n') : header() + '\n';
  return base + entry + '\n';
}

export function addLearning(root: string, file: string, entry: string): string {
  const p = resolve(root, file);
  mkdirSync(dirname(p), { recursive: true });
  const next = appendEntry(existsSync(p) ? readFileSync(p, 'utf8') : '', entry);
  writeFileSync(p, next, 'utf8');
  return p;
}

// Words that mean "this is a false alarm" in a reply to a tollbar comment.
export const IGNORE_REPLY =
  /(^|[^\p{L}])(ignor(a|á|ar|alo|álo|e|en)|no (lo )?marques|falso positivo|false positive|no aplica|no es (un )?problema|not an issue|wontfix)(?!\p{L})/iu;
