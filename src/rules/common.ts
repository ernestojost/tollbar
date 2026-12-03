import { createHash } from 'node:crypto';
import type { Category, FileDiff, Finding, NumberedLine, Severity } from '../types.ts';
import { m, type Msg } from '../i18n.ts';

export interface RuleContext {
  root: string;
  /** Reads a file as it is in the reviewed version. */
  readFile(path: string): string | null;
  checkRegistry: boolean;
  /** Reviewing the whole project (tollbar review --all), not a change. */
  audit?: boolean;
}

export interface Rule {
  id: string;
  check(file: FileDiff, ctx: RuleContext): Finding[] | Promise<Finding[]>;
}

export function fingerprint(file: string, key: string, evidence: string): string {
  const norm = evidence.replace(/\s+/g, ' ').trim().toLowerCase();
  return createHash('sha1').update(`${file}\u0000${key}\u0000${norm}`).digest('hex').slice(0, 12);
}

export interface FindingInput {
  rule: string;
  file: string;
  line: number;
  severity: Severity;
  category: Category;
  title: Msg;
  explanation: Msg;
  fix?: Msg;
  evidence?: string;
}

export function ruleFinding(f: FindingInput): Finding {
  return {
    id: fingerprint(f.file, f.rule, f.evidence ?? String(f.line)),
    source: 'rule',
    confidence: 1,
    ...f,
    title: m(f.title),
    explanation: m(f.explanation),
    fix: f.fix === undefined ? undefined : m(f.fix),
  };
}

export function ext(path: string): string {
  const base = path.split('/').pop() ?? path;
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}

export const JS_EXT = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'astro']);
export const PHP_EXT = new Set(['php', 'phtml', 'inc']);

export function isTestFile(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec)\//i.test(path) || /[._-](test|spec)\.[a-z]+$/i.test(path) || /(^|\/)test_[^/]+\.py$/i.test(path);
}

/** Trims long evidence so reports stay readable. */
export function clip(text: string, max = 160): string {
  const t = text.trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Runs a list of line regexes over the added lines of a file. */
export function scanLines(
  added: NumberedLine[],
  test: (text: string) => boolean,
  make: (l: NumberedLine) => Finding,
  limit = 3,
): Finding[] {
  const out: Finding[] = [];
  for (const l of added) {
    if (test(l.text)) {
      out.push(make(l));
      if (out.length >= limit) break;
    }
  }
  return out;
}
