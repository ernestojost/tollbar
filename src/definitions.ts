import { contextRanges, defName, estimateTokens, isCode } from './context.ts';
import { matchesAny } from './diff.ts';
import { isSecretFile } from './rules/files.ts';
import type { GrepHit } from './git.ts';
import { isTestFile } from './rules/common.ts';
import { redactSecrets } from './rules/secrets.ts';
import type { FileDiff } from './types.ts';

/**
 * <definitions>: the code of the functions a change calls, so the AI can check each call against what
 * it calls (argument order, units, what it returns, how it fails). Found by name with one `git grep`
 * per review; when a name is defined in several places and the changed file doesn't say which one,
 * nothing is sent: the wrong function is worse than none.
 */

const MAX_NAMES = 12;
const MAX_DEFS = 6;
const MAX_TOKENS = 1500;
const MAX_LINES = 30;
const HEAD_LINES = 24;
const SHORT_LINES = 12;
const MAX_COMMENT = 6;
const HARD_STOP = 200;
/** All the names of one review, in the one git grep. */
export const MAX_GREP_NAMES = 200;

const KEYWORDS = new Set([
  'if', 'for', 'foreach', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'instanceof', 'await', 'async',
  'new', 'delete', 'void', 'yield', 'super', 'this', 'self', 'import', 'require', 'export', 'from', 'elif', 'else',
  'and', 'or', 'not', 'in', 'of', 'with', 'print', 'echo', 'isset', 'unset', 'empty', 'array', 'list', 'def', 'fn',
  'func', 'match', 'when', 'case', 'sizeof', 'constructor', 'lambda', 'assert', 'raise', 'throw', 'defer', 'go',
  'make', 'len', 'cap', 'append', 'panic', 'range', 'map', 'str', 'int', 'float', 'bool', 'dict', 'set', 'tuple',
  'type', 'isinstance', 'hasattr', 'getattr', 'setattr', 'super', 'compact', 'extract', 'sprintf', 'printf',
  'main', 'init', 'get', 'run', 'update', 'create', 'render', 'handler', 'callback', 'test', 'it', 'describe',
  'setup', 'index', 'default', 'expect',
]);

/** Receivers whose methods are the language's or the platform's, never the project's. */
const GLOBAL_RECEIVERS = new Set([
  'console', 'Math', 'JSON', 'Object', 'Array', 'Promise', 'Number', 'String', 'Date', 'Reflect', 'Symbol', 'Intl',
  'BigInt', 'Buffer', 'URL', 'URLSearchParams', 'document', 'window', 'navigator', 'location', 'localStorage',
  'sessionStorage', 'process', 'fs', 'path', 'os', 'crypto', 'http', 'https', 'child_process', 're', 'json', 'math',
  'time', 'datetime', 'os', 'sys', 'np', 'pd', 'Str', 'Arr', 'DB', 'Log', 'Carbon', 'React', 'Vue', 'assert',
]);

/** Methods everyone has (arrays, strings, promises, maps, responses, ORMs): skipped on `x.name(` unless x is this/self. */
const UBIQUITOUS = new Set([
  'map', 'filter', 'find', 'findIndex', 'some', 'every', 'reduce', 'forEach', 'push', 'pop', 'shift', 'unshift',
  'slice', 'splice', 'concat', 'join', 'split', 'includes', 'indexOf', 'keys', 'values', 'entries', 'get', 'set',
  'has', 'add', 'delete', 'clear', 'then', 'catch', 'finally', 'send', 'json', 'status', 'end', 'write', 'render',
  'redirect', 'format', 'replace', 'replaceAll', 'trim', 'toString', 'toFixed', 'parse', 'stringify', 'append',
  'items', 'save', 'create', 'update', 'remove', 'query', 'exec', 'execute', 'test', 'match', 'on', 'off', 'emit',
  'once', 'listen', 'use', 'bind', 'call', 'apply', 'log', 'error', 'warn', 'info', 'debug', 'next', 'sort',
  'reverse', 'fill', 'assign', 'startsWith', 'endsWith', 'padStart', 'padEnd', 'toLowerCase', 'toUpperCase',
  'substring', 'substr', 'charAt', 'lower', 'upper', 'strip', 'encode', 'decode', 'read', 'close', 'open', 'flush',
  'getAttribute', 'setAttribute', 'addEventListener', 'removeEventListener', 'querySelector', 'querySelectorAll',
  'appendChild', 'preventDefault', 'stopPropagation', 'toISOString', 'getTime', 'now', 'resolve', 'reject', 'all',
  'first', 'where', 'select', 'insert', 'count', 'pipe', 'subscribe', 'flat', 'flatMap', 'at', 'fetch', 'send',
]);

const SELF = new Set(['this', 'self', '$this', 'static']);

export interface CalledName {
  name: string;
  args: number;
}

/** The line without its text literals and end-of-line comment: what's left is code. */
function codeOnly(text: string, path: string): string {
  const t = text.trim();
  if (t.startsWith('*') || t.startsWith('/*') || t.startsWith('//')) return '';
  let s = text.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
  const slash = s.indexOf('//');
  if (slash >= 0) s = s.slice(0, slash);
  if (/\.(py|php|rb|sh)$/i.test(path)) {
    const hash = s.indexOf('#');
    if (hash >= 0 && !s.slice(hash).startsWith('#[')) s = s.slice(0, hash);
  }
  return s;
}

/** Top-level commas up to the parenthesis that closes at `open`, on the same line (none: 1). */
function countArgs(s: string, open: number): number {
  let depth = 0;
  let commas = 0;
  let any = false;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return any ? commas + 1 : 0;
    } else if (depth === 1) {
      if (c === ',') commas++;
      else if (!/\s/.test(c)) any = true;
    }
  }
  return 1;
}

/** Text ending in a member access (`x.`, `?.`, `->`, `::`), but not a spread (`...f(`). */
const MEMBER_BEFORE = /(?:(?<!\.)\.|\?\.|->|::)\s*$/;
const CALL = /(?<![\w$])((?:[A-Za-z_$][\w$]*\s*(?:\.|\?\.|->|::)\s*)*)([A-Za-z_$][\w$]*)\s*\(/g;

/**
 * Names of the functions the added lines call, that the project may define: up to 12, the ones with
 * 2 or more arguments first (where swapped arguments and wrong units live), then 1, then none.
 */
export function calledNames(file: FileDiff): CalledName[] {
  if (!isCode(file.path)) return [];
  const found = new Map<string, CalledName & { at: number }>();
  let at = 0;
  for (const l of file.added) {
    const code = codeOnly(l.text, file.path);
    if (!code.trim()) continue;
    const own = defName(l.text);
    for (const m of code.matchAll(CALL)) {
      const prefix = m[1];
      const name = m[2];
      if (name.length < 3 || KEYWORDS.has(name) || name === own) continue;
      // `).end(` or `]?.then(`: a method of whatever came before, with no name to go by
      const chained = MEMBER_BEFORE.test(code.slice(0, m.index));
      if (prefix || chained) {
        const receiver = chained ? '' : prefix.split(/\s*(?:\.|\?\.|->|::)\s*/)[0];
        if (GLOBAL_RECEIVERS.has(receiver)) continue;
        if (UBIQUITOUS.has(name) && !SELF.has(receiver)) continue;
      }
      const args = countArgs(code, (m.index ?? 0) + m[0].length - 1);
      const prev = found.get(name);
      if (prev) prev.args = Math.max(prev.args, args);
      else found.set(name, { name, args, at: at++ });
    }
  }
  const rank = (n: CalledName) => (n.args >= 2 ? 0 : n.args === 1 ? 1 : 2);
  return [...found.values()]
    .sort((a, b) => rank(a) - rank(b) || a.at - b.at)
    .slice(0, MAX_NAMES)
    .map(({ name, args }) => ({ name, args }));
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const defRes = new Map<string, RegExp[]>();

/** Whether `line` defines `name` (git grep only narrows it down; this has the word boundaries). */
export function isDefinitionOf(line: string, name: string): boolean {
  let res = defRes.get(name);
  if (!res) {
    const n = esc(name);
    const b = '(?<![\\w$])';
    const a = '(?![\\w$])';
    res = [
      new RegExp(`${b}(?:function\\s*\\*?|def|func|fn|class)\\s+&?${n}${a}`),
      new RegExp(`${b}(?:const|let|var)\\s+${n}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:function${a}|\\([^)]*\\)\\s*(?::[^=]+)?=>|[A-Za-z_$][\\w$]*\\s*=>|\\(\\s*$)`),
      new RegExp(`^\\s*(?:(?:export|public|private|protected|static|async|override)\\s+)*${n}\\s*(?:<[^>]*>)?\\([^;]*\\)[^;]*\\{\\s*$`),
      new RegExp(`${b}${n}\\s*:\\s*(?:async\\s*)?function${a}`),
      new RegExp(`${b}${n}\\s*=\\s*(?:async\\s*)?(?:function${a}|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)`),
      new RegExp(`${b}exports\\.${n}\\s*=(?!=)`),
    ];
    defRes.set(name, res);
  }
  return res.some((re) => re.test(line));
}

const indentOf = (s: string) => /^\s*/.exec(s)![0].replace(/\t/g, '    ').length;

/** The last line (0-based) of the definition that starts at `start`. Not a parser: brace counting, or indentation in Python. */
export function blockEnd(lines: string[], start: number, path: string): number {
  const stop = Math.min(lines.length - 1, start + HARD_STOP);
  if (/\.py$/i.test(path)) {
    const base = indentOf(lines[start]);
    let i = start;
    let parens = 0;
    // the signature may span lines: up to the ":" that closes it
    for (; i <= stop; i++) {
      const code = codeOnly(lines[i], path);
      for (const c of code) parens += c === '(' || c === '[' ? 1 : c === ')' || c === ']' ? -1 : 0;
      if (parens <= 0 && code.trimEnd().endsWith(':')) break;
    }
    let end = i;
    for (let j = i + 1; j <= stop; j++) {
      if (!lines[j].trim()) continue;
      if (indentOf(lines[j]) <= base) break;
      end = j;
    }
    return end;
  }
  let depth = 0;
  let parens = 0;
  let opened = false;
  let quote = '';
  for (let i = start; i <= stop; i++) {
    const s = lines[i];
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (quote) {
        if (c === '\\') k++;
        else if (c === quote) quote = '';
        continue;
      }
      if (c === '/' && s[k + 1] === '/') break;
      if (c === '"' || c === "'" || c === '`') quote = c;
      // braces inside the parameters ({ a, b } = {}) are not the body; a callback's body
      // (`get('/', async (req, res) => {`) opens after "=>" or ")" while the call's "(" is still open
      else if (c === '(' && !opened) parens++;
      else if (c === ')' && !opened) parens--;
      else if (c === '{' && !opened && parens > 0 && !/(=>|\))\s*$/.test(s.slice(0, k))) continue;
      else if (c === '}' && !opened && parens > 0) continue;
      else if (c === '{') {
        depth++;
        opened = true;
      } else if (c === '}') {
        depth--;
        if (opened && depth <= 0) return i;
      }
    }
    if (quote !== '`') quote = '';
    // no brace in the first lines: a one-expression arrow or a declaration, up to its ";"
    if (!opened && i - start >= 2) {
      for (let j = start; j <= stop; j++) if (lines[j].includes(';')) return j;
      return start;
    }
    if (!opened && s.includes(';')) return i;
  }
  return stop;
}

/** Comment and decorator lines right above a definition (where the unit or the contract is often written). */
function leadingComments(lines: string[], start: number): number {
  let from = start;
  while (from > 0 && start - from < MAX_COMMENT) {
    const t = lines[from - 1].trim();
    if (/^(\/\/|\/\*|\*|#|@)/.test(t)) from--;
    else break;
  }
  return from;
}

/** The changed file names this file (an import or a require), by its name without extension, or its folder for index files. */
function named(content: string, path: string): boolean {
  const parts = path.split('/');
  let base = (parts.pop() ?? '').replace(/\.[^.]+$/, '');
  if ((base === 'index' || base === '__init__') && parts.length) base = parts.pop()!;
  return base.length > 1 && new RegExp(`(?<![\\w$])${esc(base)}(?![\\w$])`).test(content);
}

const dir = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/**
 * Which definition to send for a name: the only one; else the one in a file the changed file names;
 * else the one in its folder; else none. One in the changed file itself wins over the rest, and is only
 * sent when <file> doesn't already show it.
 */
export function pickDefinition(hits: GrepHit[], file: FileDiff, content: string | null): GrepHit | null {
  const own = hits.filter((h) => h.file === file.path);
  if (own.length) {
    const shown = content ? contextRanges(file, content) : [];
    const outside = own.filter((h) => !shown.some(([a, b]) => h.line - 1 >= a && h.line - 1 <= b));
    return outside.length === own.length && own.length === 1 ? own[0] : null;
  }
  if (hits.length === 1) return hits[0];
  if (!content) return null;
  const imported = hits.filter((h) => named(content, h.file));
  if (imported.length === 1) return imported[0];
  const near = (imported.length ? imported : hits).filter((h) => dir(h.file) === dir(file.path));
  return near.length === 1 ? near[0] : null;
}

/** Index of definition lines by name, from the one git grep of the review. */
export function definitionIndex(hits: GrepHit[], names: Iterable<string>, ignore: string[]): Map<string, GrepHit[]> {
  const byName = new Map<string, GrepHit[]>();
  const list = [...names];
  for (const h of hits) {
    if (h.file.endsWith('.d.ts') || matchesAny(h.file, ignore) || isSecretFile(h.file)) continue;
    for (const n of list) {
      if (h.text.includes(n) && isDefinitionOf(h.text, n)) byName.set(n, [...(byName.get(n) ?? []), h]);
    }
  }
  return byName;
}

export interface Definitions {
  text: string;
  /** How many functions went in. */
  count: number;
  /** The files they came from, for --dry-run. */
  sources: string[];
}

/** Renders the definition of `name` that starts at line `start` (0-based), with the comment above it. */
function definitionRenderer(name: string, path: string, lines: string[], start: number): (max: number, head: number) => string {
  const from = leadingComments(lines, start);
  const end = blockEnd(lines, start, path);
  return (max, head) => {
    const count = end - from + 1;
    const shown = count > max ? head : count;
    const out = [`${name} — ${path}:${start + 1}`];
    for (let i = from; i < from + shown; i++) {
      const text = lines[i].length > 400 ? `${lines[i].slice(0, 400)}…` : lines[i];
      out.push(`${String(i + 1).padStart(5)}│ ${redactSecrets(text)}`);
    }
    if (count > shown) out.push(`     │ ... [${count - shown} more lines]`);
    return out.join('\n');
  };
}

/** The <definitions> body for one changed file (empty when there is nothing to send). */
export function renderDefinitions(
  file: FileDiff,
  content: string | null,
  index: Map<string, GrepHit[]>,
  read: (p: string) => string | null,
): Definitions {
  const parts: string[] = [];
  const sources: string[] = [];
  let tokens = 0;
  const testFile = isTestFile(file.path);
  for (const { name } of calledNames(file)) {
    if (parts.length >= MAX_DEFS) break;
    const hits = (index.get(name) ?? []).filter((h) => testFile || !isTestFile(h.file));
    const pick = pickDefinition(hits, file, content);
    if (!pick) continue;
    const src = read(pick.file);
    if (!src) continue;
    const lines = src.split('\n');
    const start = pick.line - 1;
    if (!lines[start] || !isDefinitionOf(lines[start], name)) continue;
    const render = definitionRenderer(name, pick.file, lines, start);
    let part = render(MAX_LINES, HEAD_LINES);
    if (tokens + estimateTokens(part) > MAX_TOKENS) {
      part = render(SHORT_LINES, SHORT_LINES);
      if (tokens + estimateTokens(part) > MAX_TOKENS) break;
    }
    tokens += estimateTokens(part);
    parts.push(part);
    if (!sources.includes(pick.file)) sources.push(pick.file);
  }
  return { text: parts.join('\n'), count: parts.length, sources };
}

// ---------------------------------------------------------------------------
// The second check (verify): the whole function around each finding, with the added lines marked.

const ENCLOSING_LOOKBACK = 80;
const BIG_FUNCTION = 80;
const AROUND_BIG = 25;
const AROUND_LOOSE = 15;

/** Lines that start a function, a method or a callback with a body (any name). */
const DEF_START = [
  /\bfunction\b\s*\*?\s*&?[\w$]*\s*\(/,
  /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:(?:export|public|private|protected|static|async|override)\s+)*(?!(?:if|for|while|switch|catch|return|else|do|try)\b)[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\([^;]*\)[^;]*\{\s*$/,
  /^\s*(?:async\s+)?def\s+\w+\s*\(/,
  /\bfunc\s+(?:\([^)]*\)\s*)?\w+\s*\(/,
  /=>\s*\{\s*$/,
];

const startsDefinition = (line: string) => DEF_START.some((re) => re.test(line));

/**
 * The lines (0-based, inclusive) to show around line `idx`: the biggest function of up to 80 lines
 * that contains it, found within the 80 lines above. A longer one: its first line plus 25 lines
 * around. None: 15 lines around.
 */
export function enclosingRanges(lines: string[], idx: number, path: string): Array<[number, number]> {
  const last = lines.length - 1;
  let fit: [number, number] | null = null;
  let inner: number | null = null;
  for (let i = idx; i >= Math.max(0, idx - ENCLOSING_LOOKBACK); i--) {
    if (!startsDefinition(lines[i] ?? '')) continue;
    const end = blockEnd(lines, i, path);
    if (end < idx) continue;
    inner ??= i;
    if (end - i + 1 <= BIG_FUNCTION) fit = [i, end];
  }
  if (fit) return [fit];
  if (inner !== null) return [[inner, inner], [Math.max(inner + 1, idx - AROUND_BIG), Math.min(last, idx + AROUND_BIG)]];
  return [[Math.max(0, idx - AROUND_LOOSE), Math.min(last, idx + AROUND_LOOSE)]];
}

/** Joins overlapping or touching ranges. */
export function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const prev = out[out.length - 1];
    if (prev && a <= prev[1] + 1) prev[1] = Math.max(prev[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Numbered lines with "+" on the ones the change added or modified; "..." between ranges. */
export function renderMarked(lines: string[], ranges: Array<[number, number]>, added: Set<number>): string {
  return mergeRanges(ranges)
    .map(([a, b]) => {
      const out: string[] = [];
      for (let i = a; i <= b && i < lines.length; i++) {
        const text = lines[i].length > 400 ? `${lines[i].slice(0, 400)}…` : lines[i];
        out.push(`${added.has(i + 1) ? '+' : ' '}${String(i + 1).padStart(4)}│ ${redactSecrets(text)}`);
      }
      return out.join('\n');
    })
    .join('\n    ...\n');
}

/**
 * For the second check, which sees only the function around each finding: the functions of the same
 * file that the shown lines call but that sit outside them. The reviewer saw the whole file, so its
 * <definitions> left them out, and without them the check could only call the finding speculative.
 * `already` is the <definitions> text the check gets anyway (names in it are skipped).
 */
export function sameFileDefinitions(path: string, lines: string[], ranges: Array<[number, number]>, already: string): string {
  if (!isCode(path)) return '';
  const merged = mergeRanges(ranges);
  const shown = (i: number) => merged.some(([a, b]) => i >= a && i <= b);
  const have = new Set([...already.matchAll(/^([A-Za-z_$][\w$]*) — \S+:\d+$/gm)].map((m) => m[1]));
  const names: string[] = [];
  for (const [a, b] of merged) {
    for (let i = a; i <= b && i < lines.length; i++) {
      const code = codeOnly(lines[i], path);
      const own = defName(lines[i]);
      for (const m of code.matchAll(CALL)) {
        const name = m[2];
        if (name.length < 3 || KEYWORDS.has(name) || name === own || have.has(name) || names.includes(name)) continue;
        // a plain call, or one on this/self: a method of another object is not defined in this file
        const receiver = m[1] ? m[1].split(/\s*(?:\.|\?\.|->|::)\s*/)[0] : '';
        const chained = MEMBER_BEFORE.test(code.slice(0, m.index));
        if (chained || (m[1] && !SELF.has(receiver))) continue;
        names.push(name);
      }
    }
  }
  const parts: string[] = [];
  let tokens = 0;
  for (const name of names) {
    if (parts.length >= MAX_DEFS) break;
    const start = lines.findIndex((l, i) => !shown(i) && isDefinitionOf(l, name));
    if (start < 0) continue;
    const render = definitionRenderer(name, path, lines, start);
    let part = render(MAX_LINES, HEAD_LINES);
    if (tokens + estimateTokens(part) > MAX_TOKENS) {
      part = render(SHORT_LINES, SHORT_LINES);
      if (tokens + estimateTokens(part) > MAX_TOKENS) break;
    }
    tokens += estimateTokens(part);
    parts.push(part);
  }
  return parts.join('\n');
}

/** The parts of a <definitions> or <usages> text about names that appear in `code`. */
export function partsAbout(text: string, code: string, kind: 'definitions' | 'usages'): string {
  if (!text) return '';
  const head = kind === 'definitions' ? /^([A-Za-z_$][\w$]*) — \S+:\d+$/ : /^"([A-Za-z_$][\w$]*)" is used in:$/;
  const parts: Array<{ name: string; lines: string[] }> = [];
  for (const line of text.split('\n')) {
    const m = head.exec(line);
    if (m) parts.push({ name: m[1], lines: [line] });
    else parts[parts.length - 1]?.lines.push(line);
  }
  return parts
    .filter((p) => new RegExp(`(?<![\\w$])${esc(p.name)}(?![\\w$])`).test(code))
    .map((p) => p.lines.join('\n'))
    .join('\n');
}
