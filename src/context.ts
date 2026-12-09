import { matchesAny } from './diff.ts';
import { isSecretFile } from './rules/files.ts';
import { grepWord } from './git.ts';
import { redactSecrets } from './rules/secrets.ts';
import type { FileDiff } from './types.ts';

const FULL_FILE_MAX_LINES = 250;
const FULL_FILE_MAX_CHARS = 14_000;
const WINDOW = 25;
const MAX_SYMBOLS = 8;
const MAX_USAGES = 5;

const DEF_PATTERNS = [
  /\bfunction\s+&?([A-Za-z_$][\w$]*)\s*\(/,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /\bclass\s+([A-Za-z_$][\w$]*)/,
  /\bdef\s+([A-Za-z_]\w*)\s*\(/,
  /^\s*(?:public|private|protected|static|async|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/,
];

const COMMON_WORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'constructor', 'render', 'main', 'init', 'get', 'set',
  'handler', 'callback', 'test', 'it', 'describe', 'setup', 'index', 'default', 'run', 'update', 'create', 'delete',
]);

export function defName(line: string): string | null {
  for (const re of DEF_PATTERNS) {
    const m = re.exec(line);
    if (m && m[1] && m[1].length > 2 && !COMMON_WORDS.has(m[1])) return m[1];
  }
  return null;
}

/** Names of functions/classes defined or modified by the diff of a file. */
export function changedSymbols(file: FileDiff, content: string | null): string[] {
  const names = new Set<string>();
  for (const l of file.added) {
    const n = defName(l.text);
    if (n) names.add(n);
  }
  if (content) {
    const lines = content.split('\n');
    for (const h of file.hunks) {
      for (let i = Math.min(h.newStart - 1, lines.length - 1); i >= Math.max(0, h.newStart - 80); i--) {
        const n = defName(lines[i] ?? '');
        if (n) {
          names.add(n);
          break;
        }
      }
    }
  }
  return [...names].slice(0, MAX_SYMBOLS);
}

const LONG_LINE = 500;
const EDGE = 120;

function clipLine(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [line clipped: ${text.length} characters]` : text;
}

/**
 * For a long changed line (minified HTML, bundles, data), shows only the part that changed,
 * with a little of what surrounds it.
 */
export function compactPair(before: string, after: string): { before: string; after: string } {
  let p = 0;
  const max = Math.min(before.length, after.length);
  while (p < max && before[p] === after[p]) p++;
  let s = 0;
  while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  const lead = p > EDGE ? `…${after.slice(p - EDGE, p)}` : after.slice(0, p);
  const tailA = after.slice(after.length - s, after.length - s + EDGE) + (s > EDGE ? '…' : '');
  const midA = after.slice(p, after.length - s);
  const midB = before.slice(p, before.length - s);
  return {
    after: `${lead}⟦${clipLine(midA, 1500)}⟧${tailA}`,
    before: `${lead}⟦${clipLine(midB, 600)}⟧${tailA}`,
  };
}

/** The diff with new-file line numbers, so the AI can point at exact lines. */
export function renderDiff(file: FileDiff): string {
  const out: string[] = [];
  for (const h of file.hunks) {
    let n = h.newStart;
    out.push(h.header);
    const lines = h.lines;
    for (let i = 0; i < lines.length; ) {
      if (lines[i][0] === ' ') {
        out.push(` ${String(n++).padStart(5)}│ ${redactSecrets(clipLine(lines[i].slice(1), 300))}`);
        i++;
        continue;
      }
      // a block of removed lines followed by added lines
      const removed: string[] = [];
      const added: string[] = [];
      while (i < lines.length && lines[i][0] === '-') removed.push(lines[i++].slice(1));
      while (i < lines.length && lines[i][0] === '+') added.push(lines[i++].slice(1));
      const long = [...removed, ...added].some((l) => l.length > LONG_LINE);
      if (long && removed.length === added.length) {
        const pairs = added.map((a, k) => compactPair(removed[k], a));
        pairs.forEach((pr) => out.push(`-     │ ${redactSecrets(pr.before)}`));
        pairs.forEach((pr) => out.push(`+${String(n++).padStart(5)}│ ${redactSecrets(pr.after)}`));
        if (out.length) out.push('       (⟦…⟧ marks only the part that changed inside a very long line)');
      } else {
        for (const r of removed) out.push(`-     │ ${redactSecrets(clipLine(r, 400))}`);
        for (const a of added) out.push(`+${String(n++).padStart(5)}│ ${redactSecrets(clipLine(a, 3000))}`);
      }
    }
  }
  return out.join('\n');
}

function numbered(lines: string[], from: number, to: number): string {
  const out: string[] = [];
  for (let i = from; i <= to && i < lines.length; i++) {
    out.push(`${String(i + 1).padStart(5)}│ ${redactSecrets(clipLine(lines[i], 400))}`);
  }
  return out.join('\n');
}

const CODE_EXT = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'astro', 'php', 'phtml', 'inc', 'py', 'rb', 'go',
  'rs', 'java', 'kt', 'cs', 'swift', 'dart', 'lua', 'luau', 'sh', 'bash', 'ps1', 'sql',
]);

export function isCode(path: string): boolean {
  const base = path.split('/').pop() ?? path;
  const i = base.lastIndexOf('.');
  return i > 0 && CODE_EXT.has(base.slice(i + 1).toLowerCase());
}

/**
 * Current version of the file, sized to the change: small code files go whole, everything else
 * gets windows around the changed hunks (markup, styles, data and text get a narrow window).
 */
export function renderFileContext(file: FileDiff, content: string | null): string {
  if (!content || file.status === 'deleted') return '';
  const lines = content.split('\n');
  return contextRanges(file, content)
    .map(([a, b]) => numbered(lines, a, b))
    .join('\n   ...\n');
}

/** The lines (0-based, inclusive) that renderFileContext shows. */
export function contextRanges(file: FileDiff, content: string): Array<[number, number]> {
  const lines = content.split('\n');
  const code = isCode(file.path);
  if (code && lines.length <= FULL_FILE_MAX_LINES && content.length <= FULL_FILE_MAX_CHARS) return [[0, lines.length - 1]];
  const window = code ? WINDOW : 6;
  const ranges: Array<[number, number]> = [];
  for (const h of file.hunks) {
    const start = Math.max(0, h.newStart - 1 - window);
    const end = Math.min(lines.length - 1, h.newStart - 1 + h.lines.length + window);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  return ranges;
}

/** Where the symbols this file defines or changes are used, outside it (and outside `ignore`). */
export function renderUsages(root: string, file: FileDiff, symbols: string[], ignore: string[] = []): string {
  const out: string[] = [];
  if (!isCode(file.path)) return '';
  for (const sym of symbols) {
    const hits = grepWord(root, sym, MAX_USAGES + 23)
      .filter((h) => h.file !== file.path && !matchesAny(h.file, ignore) && !isSecretFile(h.file))
      .slice(0, MAX_USAGES);
    if (!hits.length) continue;
    out.push(`"${sym}" is used in:`);
    for (const h of hits) out.push(`  ${h.file}:${h.line}: ${redactSecrets(h.text)}`);
  }
  return out.join('\n');
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}
