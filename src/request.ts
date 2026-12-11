import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { estimateTokens, renderDiff } from './context.ts';
import { matchesAny } from './diff.ts';
import { isSecretFile } from './rules/files.ts';
import { t } from './i18n.ts';
import { REQUEST_SCHEMA, requestSystem, requestVerifySystem, VERDICTS_SCHEMA } from './prompts.ts';
import { fingerprint } from './rules/common.ts';
import { redactSecrets } from './rules/secrets.ts';
import type { SessionState } from './session.ts';
import type { FileDiff, Finding, Range, Severity } from './types.ts';

/**
 * What was asked vs. what changed. One extra AI call compares the person's request (their messages
 * to Claude Code, read from the session transcript, or --task) with the whole change, and reports:
 *   not-done     something clearly asked for that the change doesn't do (no file, no line)
 *   unrequested  something the change does that nobody asked for (a file and a line)
 * It never goes inside the per-file review parts, so their cache keeps working when the request changes.
 */

export const NOT_DONE_SEVERITY: Severity = 'major';
export const UNREQUESTED_SEVERITY: Severity = 'minor';
export const REQUEST_MAX_MESSAGES = 12;
export const REQUEST_MAX_CHARS = 8000;
export const REQUEST_DIFF_TOKENS = 30_000;
const MESSAGE_CHARS = 2000;
const NEWEST_CHARS = 4000;
const MIN_REQUEST_CHARS = 20;
const NOT_DONE_CONFIDENCE = 0.8;
const UNREQUESTED_CONFIDENCE = 0.7;
const MAX_NOT_DONE = 3;
const MAX_UNREQUESTED = 5;
const MAX_ACTIONS = 60;
const MAX_ACTIONS_CHARS = 3000;
const READ_CHUNK = 1024 * 1024;
const READ_MAX_BYTES = 32 * 1024 * 1024;
const READ_MAX_MS = 1500;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export interface RequestMessage {
  text: string;
  /** Sent after the last check: what this change answers. Only these are judged for "not done". */
  current: boolean;
  at?: number;
}

export interface RequestInput {
  source: 'transcript' | 'task' | 'task-file';
  /** Oldest first; cleaned, secrets masked, clipped. */
  messages: RequestMessage[];
  /** The agent's last message to the person (hook only). */
  agentSaid?: string;
  /** Tools the agent used while answering the current messages: "Write src/x.ts", "Bash npm test". */
  actions?: string[];
  judgeMissing: boolean;
  whyNoMissing?: 'background' | 'plan' | 'many-repos' | 'partial' | 'nothing-new';
  /** ms: the oldest message sent. Files last changed before it weren't changed for this request. */
  since?: number;
  /** ms: the newest message sent (becomes the session's requestAt once checked). */
  newestAt?: number;
  /** The change summary of the last check in this session: the same one is not compared again. */
  lastHash?: string;
}

export interface RequestOutcome {
  source: RequestInput['source'];
  messages: number;
  chars: number;
  status: 'checked' | 'skipped' | 'failed';
  why?: string;
  judgedMissing: boolean;
  hash?: string;
  newestAt?: number;
}

export function isRequestFinding(f: Pick<Finding, 'category'>): boolean {
  return f.category === 'not-done' || f.category === 'unrequested';
}

// ---------------------------------------------------------------------------
// Reading what the person typed

/** Blocks Claude Code adds to a typed message (IDE context, reminders, command output): not the request. */
const INJECTED = [
  'system-reminder',
  'browser_instruction',
  'task-notification',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'ide_selection',
  'ide_opened_file',
  'command-message',
];

export function cleanUserText(raw: string): string {
  let s = raw;
  const cmd = /<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(s);
  if (cmd) {
    // A slash command: what matters is the command and its arguments. Without arguments it asks nothing.
    const args = (/<command-args>([\s\S]*?)<\/command-args>/.exec(s)?.[1] ?? '').trim();
    if (!args) return '';
    s = `${cmd[1].startsWith('/') ? cmd[1] : `/${cmd[1]}`} ${args}`;
  }
  for (const tag of INJECTED) s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'g'), '');
  s = s.replace(/<\/?pasted_content\b[^>]*>/g, '').trim();
  // A message that is one injected element and nothing else (a tag name with a dash, like the ones above).
  if (/^<([a-z][\w]*-[\w-]*)\b[^>]*>[\s\S]*<\/\1>$/.test(s)) return '';
  // Not typed by the person: an interruption mark, or a Stop hook's answer to the agent (tollbar's own).
  if (s.startsWith('[Request interrupted') || s.startsWith('Stop hook feedback:')) return '';
  return s;
}

export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${text.slice(0, head)}\n[… ${text.length - head - tail} chars clipped …]\n${text.slice(-tail)}`;
}

/** Lines of a file from the end, read in chunks (transcripts can be hundreds of MB). */
export function* linesFromEnd(path: string, maxBytes: number, deadline: number): Generator<string, boolean> {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return true;
  }
  try {
    let pos = statSync(path).size;
    const stopAt = Math.max(0, pos - maxBytes);
    let rest = Buffer.alloc(0);
    while (pos > stopAt) {
      if (Date.now() > deadline) return false;
      const size = Math.min(READ_CHUNK, pos - stopAt);
      pos -= size;
      const chunk = Buffer.alloc(size);
      readSync(fd, chunk, 0, size, pos);
      let buf = rest.length ? Buffer.concat([chunk, rest]) : chunk;
      let end = buf.length;
      for (let i = buf.length - 1; i >= 0; i--) {
        if (buf[i] !== 0x0a) continue;
        if (end - i - 1 > 0 && end - i - 1 <= MAX_LINE_BYTES) yield buf.subarray(i + 1, end).toString('utf8');
        end = i;
      }
      rest = buf.subarray(0, end);
      if (rest.length > MAX_LINE_BYTES) rest = Buffer.alloc(0); // one huge line (a pasted file): skip it
      buf = Buffer.alloc(0);
    }
    if (pos === 0) {
      if (rest.length) yield rest.toString('utf8');
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function userText(j: any): string | undefined {
  if (j?.type !== 'user' || j.isMeta || j.isCompactSummary || j.isSidechain || j.toolUseResult) return undefined;
  // Newer transcripts say where a "user" line came from: only what a person typed counts.
  if (j.origin && typeof j.origin === 'object' && j.origin.kind !== undefined && j.origin.kind !== 'human') return undefined;
  if (j.promptSource === 'system') return undefined;
  const c = j.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c) || c.some((b: any) => b?.type === 'tool_result')) return undefined;
  const text = c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n');
  const images = c.some((b: any) => b?.type === 'image');
  return images ? `${text}\n[image attached, not sent]` : text;
}

function relativeTo(root: string | undefined, p: string): string {
  if (!root) return p;
  const a = p.replace(/\\/g, '/');
  const r = root.replace(/\\/g, '/').replace(/\/$/, '');
  return a.toLowerCase().startsWith(`${r.toLowerCase()}/`) ? a.slice(r.length + 1) : a;
}

function actionsOf(j: any, root: string | undefined): string[] {
  if (j?.type !== 'assistant' || j.isSidechain || !Array.isArray(j.message?.content)) return [];
  const out: string[] = [];
  for (const b of j.message.content) {
    if (b?.type !== 'tool_use' || typeof b.name !== 'string') continue;
    const i = b.input ?? {};
    const target = [i.file_path, i.path, i.notebook_path, i.command].find((x) => typeof x === 'string' && x.trim());
    out.push(target ? `${b.name} ${relativeTo(root, String(target).replace(/\s+/g, ' ').trim()).slice(0, 120)}` : b.name);
  }
  return out;
}

export interface TranscriptRead {
  /** Oldest first, cleaned (not yet clipped or masked). */
  messages: Array<{ text: string; at: number }>;
  /** Tools used after the oldest current message, oldest first, without repeats. */
  actions: string[];
  /** false: a size or time cap stopped the reading before it found what it needed. */
  complete: boolean;
}

/** Reads the last typed messages of a Claude Code transcript. Never throws: a missing or odd file gives nothing. */
export function readTranscript(
  path: string,
  opts: { currentAfter?: number; root?: string; maxBytes?: number; maxMs?: number } = {},
): TranscriptRead {
  const messages: Array<{ text: string; at: number }> = [];
  const actions: string[] = [];
  // Read backwards, a tool use belongs to the current messages only once a current message shows up before it.
  let pending: string[] = [];
  let pastCurrent = false;
  const lines = linesFromEnd(path, opts.maxBytes ?? READ_MAX_BYTES, Date.now() + (opts.maxMs ?? READ_MAX_MS));
  let complete = false;
  for (;;) {
    const next = lines.next();
    if (next.done) {
      complete = next.value;
      break;
    }
    const line = next.value;
    const isUser = line.includes('"type":"user"');
    const isAssistant = !isUser && line.includes('"type":"assistant"');
    if (!isUser && !isAssistant) continue;
    if (isUser && line.includes('"toolUseResult":')) continue;
    if (isAssistant && (pastCurrent || !line.includes('"tool_use"'))) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (isAssistant) {
      pending.unshift(...actionsOf(j, opts.root));
      continue;
    }
    const raw = userText(j);
    if (raw === undefined) continue;
    const text = cleanUserText(raw);
    if (!text) continue;
    const at = Date.parse(j.timestamp ?? '') || 0;
    const current = opts.currentAfter === undefined ? messages.length === 0 : at > opts.currentAfter;
    if (current) actions.unshift(...pending);
    else pastCurrent = true;
    pending = [];
    messages.unshift({ text, at });
    if (messages.length >= REQUEST_MAX_MESSAGES) {
      complete = true;
      break;
    }
  }
  lines.return(true);
  const seen = new Set<string>();
  const unique = actions.filter((a) => !seen.has(a) && seen.add(a));
  const kept: string[] = [];
  let chars = 0;
  for (const a of unique.slice(-MAX_ACTIONS)) {
    if (chars + a.length > MAX_ACTIONS_CHARS) break;
    kept.push(a);
    chars += a.length + 1;
  }
  return { messages, actions: kept, complete };
}

/** Fits the messages in the caps: each one clipped, the oldest dropped first, the newest always kept. */
function fit(messages: RequestMessage[]): RequestMessage[] {
  const clipped = messages.map((m, i) => ({ ...m, text: clipMiddle(redactSecrets(m.text), i === messages.length - 1 ? NEWEST_CHARS : MESSAGE_CHARS) }));
  const out: RequestMessage[] = [];
  let total = 0;
  for (let i = clipped.length - 1; i >= 0; i--) {
    if (out.length && total + clipped[i].text.length > REQUEST_MAX_CHARS) break;
    out.unshift(clipped[i]);
    total += clipped[i].text.length;
  }
  return out;
}

export interface StopInput {
  transcript_path?: unknown;
  last_assistant_message?: unknown;
  background_tasks?: unknown;
  permission_mode?: unknown;
}

/** The request behind this Stop, from the session transcript. undefined when there is nothing to compare. */
export function requestFromTranscript(input: StopInput, session: SessionState | undefined, opts: { repos: number; root?: string }): RequestInput | undefined {
  if (typeof input.transcript_path !== 'string' || !input.transcript_path) return undefined;
  // Messages after the last completed check are this change's; with no memory of the session, only the newest.
  const currentAfter = session?.requestAt ?? session?.startedAt;
  const read = readTranscript(input.transcript_path, { currentAfter, root: opts.root });
  if (!read.messages.length) return undefined;
  const last = read.messages.length - 1;
  const messages = fit(read.messages.map((m, i) => ({ text: m.text, at: m.at || undefined, current: currentAfter === undefined ? i === last : m.at > currentAfter })));
  const anyCurrent = messages.some((m) => m.current);
  const whyNoMissing: RequestInput['whyNoMissing'] =
    Array.isArray(input.background_tasks) && input.background_tasks.length
      ? 'background'
      : input.permission_mode === 'plan'
        ? 'plan'
        : opts.repos > 1
          ? 'many-repos'
          : !read.complete
            ? 'partial'
            : !anyCurrent
              ? 'nothing-new'
              : undefined;
  const said = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : '';
  return {
    source: 'transcript',
    messages,
    agentSaid: said ? clipMiddle(redactSecrets(said), MESSAGE_CHARS) : undefined,
    actions: read.actions.map(redactSecrets),
    judgeMissing: !whyNoMissing,
    whyNoMissing,
    since: messages[0].at,
    newestAt: messages[messages.length - 1].at,
  };
}

export function requestFromTask(text: string, source: 'task' | 'task-file'): RequestInput | undefined {
  const s = text.trim();
  if (!s) return undefined;
  return { source, messages: [{ text: clipMiddle(redactSecrets(s), NEWEST_CHARS), current: true }], judgeMissing: true };
}

function isLocalUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Whether the conversation may be read and sent. --task is always explicit. The transcript, by
 * default, only when it goes nowhere new: Claude Code itself (the conversation is already in that
 * account) or a model on this machine. Any other AI needs request_check: true.
 */
export function requestAllowed(cfg: Pick<Config, 'requestCheck' | 'ai'>, source: RequestInput['source']): boolean {
  if (source !== 'transcript') return true;
  if (cfg.requestCheck === 'off') return false;
  if (cfg.requestCheck === 'on') return true;
  return cfg.ai.provider === 'claude-cli' || (cfg.ai.provider === 'ollama' && isLocalUrl(cfg.ai.baseUrl));
}

export function requestChars(r: RequestInput): number {
  return r.messages.reduce((s, m) => s + m.text.length, 0);
}

// ---------------------------------------------------------------------------
// What goes to the AI

const OUR_TAGS = /<\/(request|message|agent_final_message|agent_actions|changed_files|change|diff)>/g;
const escapeTags = (s: string) => s.replace(OUR_TAGS, '<\\/$1>');

function stamp(at: number | undefined): string {
  return at ? ` at="${new Date(at).toISOString().slice(0, 16).replace('T', ' ')}"` : '';
}

export function renderRequest(r: RequestInput): string {
  const source = r.source === 'transcript' ? 'conversation' : 'task';
  const msgs = r.messages.map((m, i) => `<message n="${i + 1}"${stamp(m.at)}${m.current ? ' current="true"' : ''}>\n${escapeTags(m.text)}\n</message>`);
  return [
    `<request source="${source}">\n${msgs.join('\n')}\n</request>`,
    r.agentSaid && `<agent_final_message>\n${escapeTags(r.agentSaid)}\n</agent_final_message>`,
    r.actions?.length && `<agent_actions>\n${r.actions.map((a) => `- ${escapeTags(a)}`).join('\n')}\n</agent_actions>`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export interface ChangeSummary {
  text: string;
  hash: string;
  /** Files whose diff was sent. */
  shown: Set<string>;
}

/** Every file in the change, and the diff of the ones that fit (lockfiles, binaries, ignored files and files with secrets only by name). */
export function changeSummary(all: FileDiff[], ignore: string[], before: Set<string>): ChangeSummary {
  const shown = new Set<string>();
  const diffs: string[] = [];
  let tokens = 0;
  for (const f of all) {
    if (f.binary || matchesAny(f.path, ignore) || isSecretFile(f.path) || !f.hunks.length) continue;
    const block = `<diff file="${f.path}" status="${f.status}">\n${escapeTags(renderDiff(f))}\n</diff>`;
    const n = estimateTokens(block);
    if (tokens + n > REQUEST_DIFF_TOKENS) continue;
    tokens += n;
    shown.add(f.path);
    diffs.push(block);
  }
  const list = all.map((f) => {
    const attrs = [
      f.oldPath && f.oldPath !== f.path ? `from ${f.oldPath}` : '',
      f.binary ? 'binary' : `+${f.added.length} −${f.removedCount}`,
      before.has(f.path) ? 'before_request="true"' : '',
      shown.has(f.path) || f.binary ? '' : '(diff not shown)',
    ].filter(Boolean);
    return `- ${f.path} · ${f.status} · ${attrs.join(' · ')}`;
  });
  const text = `<changed_files>\n${list.join('\n')}\n</changed_files>\n\n<change>\n${diffs.join('\n\n')}\n</change>`;
  return { text, hash: createHash('sha1').update(text).digest('hex').slice(0, 16), shown };
}

/** Files of a working-tree change last written before the request: already there, not this request's work. */
export function beforeRequest(root: string, range: Pick<Range, 'head'>, files: FileDiff[], since: number | undefined): Set<string> {
  const out = new Set<string>();
  if (!since || range.head !== 'WORKTREE') return out;
  for (const f of files) {
    if (f.status === 'deleted') continue;
    try {
      if (statSync(join(root, f.path)).mtimeMs < since - 2000) out.add(f.path);
    } catch {
      // gone since the diff was taken: nothing to say about it
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Checking what came back

const quoteNorm = (s: string) =>
  s
    .replace(/["'“”‘’«»`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
const lineNorm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

function fixFor(category: 'not-done' | 'unrequested'): string {
  return category === 'not-done'
    ? t('Pedile al agente que lo haga, o sacalo de la tarea.', 'Ask your agent to do it, or drop it from the task.')
    : t('Pedile al agente que lo deshaga, o dejalo si lo querés.', 'Ask your agent to undo it, or keep it if you want it.');
}

export function validateNotDone(raw: any, r: RequestInput): { finding?: Finding; reason?: string } {
  if (!r.judgeMissing) return { reason: t('esta vez no se juzga lo no hecho', 'not-done is not judged this time') };
  const quote = String(raw?.quote ?? '').split('\n')[0].trim().replace(/^["'“”«»]+|["'“”«»]+$/g, '').trim();
  const q = quoteNorm(quote);
  if (q.length < 8) return { reason: t('sin cita del pedido', 'no quote from the request') };
  if (!r.messages.some((m) => m.current && quoteNorm(m.text).includes(q))) return { reason: t('la cita no está en lo pedido', 'the quote is not in what was asked') };
  const confidence = typeof raw?.confidence === 'number' ? raw.confidence : 0;
  if (confidence < NOT_DONE_CONFIDENCE) return { reason: t('poca confianza', 'low confidence') };
  return {
    finding: {
      id: fingerprint('', 'ai:not-done', q),
      source: 'ai',
      file: '',
      line: 0,
      severity: NOT_DONE_SEVERITY,
      category: 'not-done',
      title: String(raw?.title ?? '').trim() || t('Pedido sin hacer', 'Asked for, not done'),
      explanation: String(raw?.explanation ?? '').trim(),
      fix: fixFor('not-done'),
      evidence: redactSecrets(quote).slice(0, 200),
      confidence,
    },
  };
}

export function validateUnrequested(raw: any, all: FileDiff[], shown: Set<string>, before: Set<string>): { finding?: Finding; reason?: string } {
  const name = String(raw?.file ?? '');
  const file = all.find((f) => f.path === name) ?? all.find((f) => name && name.endsWith(f.path));
  if (!file) return { reason: t(`archivo "${name}" no está en el cambio`, `file "${name}" is not in the change`) };
  if (before.has(file.path)) return { reason: t('ya estaba cambiado antes del pedido', 'already changed before the request') };
  if (!shown.has(file.path)) return { reason: t('su diff no se mandó', 'its diff was not sent') };
  const confidence = typeof raw?.confidence === 'number' ? raw.confidence : 0;
  if (confidence < UNREQUESTED_CONFIDENCE) return { reason: t('poca confianza', 'low confidence') };
  let line = 0;
  let evidence = '';
  if (file.status === 'deleted') {
    evidence = file.path;
  } else {
    evidence = (
      String(raw?.evidence ?? '')
        .split('\n')
        .map((l) => l.replace(/^[+\- ]?\s*\d*\s*│\s?/, ''))
        .find((l) => l.trim()) ?? ''
    ).trim();
    const ev = lineNorm(evidence).slice(0, 80);
    if (!ev) return { reason: t('sin cita del código', 'no quote from the code') };
    const matches = (text: string) => {
      const l = lineNorm(text);
      return l.includes(ev) || (l.length > 10 && ev.includes(l));
    };
    let found = false;
    for (const h of file.hunks) {
      let n = h.newStart;
      for (const l of h.lines) {
        const kind = l[0];
        if ((kind === '+' || kind === '-') && matches(l.slice(1))) {
          line = n;
          found = true;
          break;
        }
        if (kind !== '-') n++;
      }
      if (found) break;
    }
    if (!found) return { reason: t('la cita no coincide con el código', 'the quote does not match the code') };
  }
  return {
    finding: {
      id: fingerprint(file.path, 'ai:unrequested', evidence),
      source: 'ai',
      file: file.path,
      line,
      severity: UNREQUESTED_SEVERITY,
      category: 'unrequested',
      title: String(raw?.title ?? '').trim() || t('Cambio no pedido', 'Not asked for'),
      explanation: String(raw?.explanation ?? '').trim(),
      fix: fixFor('unrequested'),
      evidence: redactSecrets(evidence).slice(0, 200),
      confidence,
    },
  };
}

type Call = (system: string, prefix: string, prompt: string, schema: Record<string, unknown>) => Promise<any>;

export interface RequestCheckResult {
  findings: Finding[];
  dropped: Array<{ finding: Finding; reason: string }>;
  /** false: the verification call failed (the findings are kept, unverified, and not cached). */
  verified: boolean;
  errors: string[];
}

export function requestPrompt(r: RequestInput, summary: ChangeSummary): string {
  return `${renderRequest(r)}\n\n${summary.text}`;
}

/** The call, the checks in code, and the skeptical second pass. Throws only if the first call fails. */
export async function requestCheck(args: {
  call: Call;
  request: RequestInput;
  summary: ChangeSummary;
  all: FileDiff[];
  before: Set<string>;
  language: string;
  verify: boolean;
}): Promise<RequestCheckResult> {
  const { request: r, summary } = args;
  const prompt = requestPrompt(r, summary);
  const data = await args.call(requestSystem(args.language, { missing: r.judgeMissing }), '', prompt, REQUEST_SCHEMA as unknown as Record<string, unknown>);
  const out: RequestCheckResult = { findings: [], dropped: [], verified: true, errors: [] };
  const drop = (raw: any, reason: string, category: 'not-done' | 'unrequested') =>
    out.dropped.push({
      finding: { id: '', source: 'ai', file: String(raw?.file ?? ''), line: Number(raw?.line) || 0, severity: 'minor', category, title: String(raw?.title ?? ''), explanation: '' },
      reason,
    });
  const notDone: Finding[] = [];
  for (const raw of Array.isArray(data?.not_done) ? data.not_done : []) {
    const v = validateNotDone(raw, r);
    if (v.finding && !notDone.some((f) => f.id === v.finding!.id)) notDone.push(v.finding);
    else if (!v.finding) drop(raw, v.reason ?? t('inválido', 'invalid'), 'not-done');
  }
  const unrequested: Finding[] = [];
  for (const raw of Array.isArray(data?.unrequested) ? data.unrequested : []) {
    const v = validateUnrequested(raw, args.all, summary.shown, args.before);
    if (v.finding && !unrequested.some((f) => f.id === v.finding!.id)) unrequested.push(v.finding);
    else if (!v.finding) drop(raw, v.reason ?? t('inválido', 'invalid'), 'unrequested');
  }
  const byConfidence = (a: Finding, b: Finding) => (b.confidence ?? 0) - (a.confidence ?? 0);
  for (const [list, max] of [
    [notDone, MAX_NOT_DONE],
    [unrequested, MAX_UNREQUESTED],
  ] as const) {
    list.sort(byConfidence);
    for (const f of list.splice(max)) out.dropped.push({ finding: f, reason: t('demasiados', 'too many') });
  }
  let findings = [...notDone, ...unrequested];

  if (args.verify && findings.length) {
    const list = findings
      .map((f, i) =>
        f.category === 'not-done'
          ? `<finding id="r${i}" kind="not_done">\nQuote: ${f.evidence}\n${f.title}\n${f.explanation}\n</finding>`
          : `<finding id="r${i}" kind="unrequested">\n${f.file}:${f.line}\nQuote: ${f.evidence}\n${f.title}\n${f.explanation}\n</finding>`,
      )
      .join('\n');
    try {
      const v = await args.call(requestVerifySystem(args.language), '', `${prompt}\n\n<findings>\n${list}\n</findings>`, VERDICTS_SCHEMA as unknown as Record<string, unknown>);
      const verdicts = new Map<string, { keep: boolean; reason: string }>();
      for (const x of Array.isArray(v?.verdicts) ? v.verdicts : []) verdicts.set(String(x.id), x);
      findings = findings.filter((f, i) => {
        const x = verdicts.get(`r${i}`);
        if (x && x.keep === false) {
          out.dropped.push({ finding: f, reason: t(`verificación: ${x.reason}`, `verification: ${x.reason}`) });
          return false;
        }
        return true;
      });
    } catch (err) {
      out.verified = false;
      out.errors.push((err as Error).message);
    }
  }
  out.findings = findings;
  return out;
}

export { MIN_REQUEST_CHARS };
