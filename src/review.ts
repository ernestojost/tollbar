import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { estimateCost, knownPrice, recordSpend, spentThisMonth } from './budget.ts';
import { cacheDir, cacheGet, cacheKey, cachePrune, cachePut } from './cache.ts';
import { join, resolve } from 'node:path';
import { loadConfig, type Config } from './config.ts';
import { changedSymbols, estimateTokens, renderDiff, renderFileContext, renderUsages } from './context.ts';
import { calledNames, definitionIndex, enclosingRanges, MAX_GREP_NAMES, partsAbout, renderDefinitions, renderMarked, sameFileDefinitions } from './definitions.ts';
import { matchesAny, parseDiff, untrackedAsDiff } from './diff.ts';
import { isSecretFile } from './rules/files.ts';
import { commitMessages, getDiff, grepDefinitions, readFileAt, repoRoot, resolveRange, untrackedFiles, type GrepHit, type RangeOptions } from './git.ts';
import { makeDriver } from './llm.ts';
import { destination } from './destination.ts';
import { FINDINGS_SCHEMA, reviewSystem, VERDICTS_SCHEMA, verifySystem } from './prompts.ts';
import { runRules } from './rules/index.ts';
import { removedStillUsed } from './rules/removed.ts';
import { fingerprint } from './rules/common.ts';
import { redactSecrets } from './rules/secrets.ts';
import { isSuppressed, loadLearnings } from './learnings.ts';
import {
  beforeRequest,
  changeSummary,
  isRequestFinding,
  MIN_REQUEST_CHARS,
  requestAllowed,
  requestCheck,
  requestChars,
  requestPrompt,
  type ChangeSummary,
  type RequestCheckResult,
  type RequestInput,
  type RequestOutcome,
} from './request.ts';
import { requestSystem } from './prompts.ts';
import { t } from './i18n.ts';
import {
  REVIEW_CATEGORIES,
  SEVERITY_RANK,
  type Category,
  type FileDiff,
  type Finding,
  type LlmDriver,
  type Range,
  type Severity,
} from './types.ts';

export interface ReviewOptions extends RangeOptions {
  cwd: string;
  ai?: boolean;
  gate?: Severity | 'none';
  model?: string;
  maxFindings?: number;
  minSeverity?: Severity;
  checkRegistry?: boolean;
  /** Show what would be sent to the AI and where, and send nothing (no AI call, no npm lookup). */
  dryRun?: boolean;
  /** With dryRun: write the exact text that would be sent to this file. */
  dumpFile?: string;
  /** Same as require_ai in the config: the AI must review everything, or the result says so (exit 4). */
  requireAi?: boolean;
  /** Only send these files to the AI (rules still run on everything). Used for incremental PR reviews. */
  aiFiles?: Set<string>;
  /** false: ignore the AI answers saved from earlier reviews and ask again (--no-cache). */
  cache?: boolean;
  /** What was asked (--task, or the Claude Code conversation): also compared with the change. */
  request?: RequestInput;
  /**
   * Only these files belong to the change (the Stop hook: the files this agent session touched).
   * Everything else is left out of the rules, the AI and the request check, and isn't mentioned.
   */
  onlyFiles?: (path: string, status: FileDiff['status']) => boolean;
  onProgress?: (msg: string) => void;
}

export interface Dropped {
  finding: Finding;
  reason: string;
  /** Who dropped it: validation of the AI answer, the second check, a rule on the same spot, or the request check. */
  stage?: 'invalid' | 'verify' | 'rule' | 'request';
}

export type AiStage = 'review' | 'verify' | 'request';
export type StageUsage = Record<AiStage, { calls: number; inputTokens: number; outputTokens: number }>;

export interface DryRun {
  /** Where the code would go, in plain words ('' = no AI configured). */
  destination: string;
  provider: string;
  model?: string;
  parts: number;
  files: string[];
  /** Files too large for the AI. */
  left: string[];
  /** Files that hold secrets or data (.env, keys, dumps, logs): only the rules see them. */
  secretFiles: string[];
  /** Files the AI already reviewed exactly like this: their saved answer is reused, nothing is sent. */
  cached: string[];
  inputTokens: number;
  costUsd?: number;
  /** Secrets masked in what would be sent. */
  redacted: number;
  /** Project rules and learnings files sent along. */
  extras: string[];
  /** Whether undeclared imports would be looked up on the public npm registry (skipped in the dry run). */
  npmLookups: boolean;
  /** What was asked, sent in one extra call to compare it with the change. */
  request?: { source: RequestInput['source']; messages: number; chars: number; tokens: number };
  /** The code of functions the change calls, sent along (how many, and from which files). */
  definitions?: { count: number; files: string[] };
}

export interface ReviewResult {
  root: string;
  range: Range;
  config: Config;
  files: FileDiff[];
  skipped: string[];
  added: number;
  removed: number;
  findings: Finding[];
  hidden: Finding[];
  /** Findings hidden by .tollbar/learnings.md. */
  suppressed: Finding[];
  hiddenCount: number;
  dropped: Dropped[];
  ai: string | null;
  aiErrors: string[];
  /**
   * What the AI actually did: "ran" (everything it was given), "partial" (some parts failed or were
   * too large), "failed" (nothing came back), "budget" (skipped by the monthly cap), "off" (no AI
   * configured, --no-ai, or nothing to send).
   */
  aiStatus: 'ran' | 'partial' | 'failed' | 'budget' | 'off';
  /** require_ai / --require-ai was set and the AI did not review everything. */
  aiMissing: boolean;
  /** --dry-run: what would have been sent, and where. Nothing was. */
  dryRun?: DryRun;
  /** What was asked vs. what changed: whether it was compared, and why not. */
  request?: RequestOutcome;
  /** Files the AI looked at (empty when the AI did not run). */
  aiFiles: string[];
  /** Of those, the ones whose answer came from an earlier review of the exact same change (no call made). */
  cachedFiles: string[];
  /** Informational messages (budget, skipped AI). */
  notes: string[];
  /** Spend recorded for this month on this machine, after this review (only when a budget is set or there was a cost). */
  monthSpentUsd?: number;
  costUsd: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** The same calls and tokens, split by what they were for. */
  stages: StageUsage;
  /** The model ids the AI reported (an alias like "sonnet" resolves to one of these). */
  aiModels: string[];
  durationMs: number;
  /** With onlyFiles: how many changed files were kept, and how many were left out as someone else's. */
  scoped?: { kept: number; left: number };
  /** red: something major or worse; yellow: only minor; green: nothing. */
  light: 'red' | 'yellow' | 'green';
  gate: Severity | 'none';
  blocked: boolean;
}

const BATCH_TOKENS = 60_000;
const MAX_BATCHES = 6;
/** The second check goes in groups: up to 15 findings or 30k tokens each, at most 4 groups. */
const VERIFY_BATCH = 15;
const VERIFY_BATCH_TOKENS = 30_000;
const MAX_VERIFY_BATCHES = 4;
const MAX_UNTRACKED_BYTES = 512 * 1024;

function readRepoText(root: string, names: string[], maxChars: number): string {
  const parts: string[] = [];
  for (const name of names) {
    const p = resolve(root, name);
    if (!existsSync(p)) continue;
    try {
      const t = readFileSync(p, 'utf8').trim();
      if (t) parts.push(`## ${name}\n${t.slice(0, maxChars)}`);
    } catch {}
  }
  return parts.join('\n\n');
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

interface Batch {
  files: FileDiff[];
  body: string;
}

interface Block {
  file: FileDiff;
  text: string;
  /** Files whose functions went in <definitions> (empty when none did). */
  defs: string[];
  defCount: number;
  /** The <definitions> and <usages> texts the reviewer saw: the second check gets the same. */
  defsText: string;
  usagesText: string;
}

/**
 * What the AI gets for one file: its diff, the new version around the changes, where the changed
 * symbols are used, and the code of the functions the new lines call.
 */
function renderBlock(root: string, f: FileDiff, read: (p: string) => string | null, defIndex: Map<string, GrepHit[]>, ignore: string[]): Block {
  const content = read(f.path);
  const block = `<diff file="${f.path}" status="${f.status}">\n${renderDiff(f)}\n</diff>`;
  const ctxText = renderFileContext(f, content);
  const usages = renderUsages(root, f, changedSymbols(f, content), ignore);
  let defs: { text: string; count: number; sources: string[] } = { text: '', count: 0, sources: [] };
  try {
    defs = renderDefinitions(f, content, defIndex, read);
  } catch {
    // not a parser: on odd code the block goes without definitions, never fails the review
  }
  const withCtx =
    block +
    (ctxText ? `\n<file path="${f.path}" version="new">\n${ctxText}\n</file>` : '') +
    (usages ? `\n<usages>\n${usages}\n</usages>` : '') +
    (defs.text ? `\n<definitions>\n${defs.text}\n</definitions>` : '');
  if (estimateTokens(withCtx) <= BATCH_TOKENS) return { file: f, text: withCtx, defs: defs.sources, defCount: defs.count, defsText: defs.text, usagesText: usages };
  const none = { file: f, defs: [], defCount: 0, defsText: '', usagesText: '' };
  if (estimateTokens(block) > BATCH_TOKENS) return { ...none, text: block.slice(0, BATCH_TOKENS * 3) + '\n[diff clipped: too long]\n</diff>' };
  return { ...none, text: block };
}

function buildBatches(blocks: Block[], progress: (m: string) => void): { batches: Batch[]; left: string[] } {
  const batches: Batch[] = [];
  const left: string[] = [];
  let cur: Batch = { files: [], body: '' };
  for (const { file: f, text: block } of blocks) {
    if (cur.files.length && estimateTokens(cur.body + block) > BATCH_TOKENS) {
      batches.push(cur);
      cur = { files: [], body: '' };
    }
    if (batches.length >= MAX_BATCHES) {
      left.push(f.path);
      continue;
    }
    cur.files.push(f);
    cur.body += (cur.body ? '\n\n' : '') + block;
  }
  if (cur.files.length && batches.length < MAX_BATCHES) batches.push(cur);
  if (left.length) progress(t(`El cambio es muy grande: ${left.length} archivos quedan sin revisión de IA (solo reglas).`, `The change is very large: ${left.length} files get no AI review (rules only).`));
  return { batches, left };
}

/** Keeps a suggestion only if it is real code that differs from the current line. */
function cleanSuggestion(raw: unknown, current: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.replace(/^```\w*\n?/, '').replace(/\n?```\s*$/, '').replace(/\s+$/, '');
  if (!s.trim() || s.includes('[REDACTED]')) return undefined;
  if (current !== undefined && s.trim() === current.trim()) return undefined;
  return s;
}

/** Checks that an AI finding points at a real changed line and quotes real code. */
function validate(raw: any, batch: Batch, read: (p: string) => string | null): { finding?: Finding; reason?: string } {
  const file = batch.files.find((f) => f.path === raw?.file) ?? batch.files.find((f) => String(raw?.file ?? '').endsWith(f.path));
  if (!file) return { reason: t(`archivo "${raw?.file}" no está en el cambio`, `file "${raw?.file}" is not in the change`) };
  const severity: Severity = ['critical', 'major', 'minor', 'info'].includes(raw.severity) ? raw.severity : 'minor';
  const category: Category = (REVIEW_CATEGORIES as string[]).includes(raw.category) ? raw.category : 'bug';
  const evidence = (
    String(raw.evidence ?? '')
      .split('\n')
      .map((l) => l.replace(/^[+\- ]?\s*\d*\s*│\s?/, ''))
      .find((l) => l.trim()) ?? ''
  ).trim();
  let line = Number.isInteger(raw.line) ? raw.line : Number.parseInt(raw.line, 10);
  const addedNums = new Set(file.added.map((l) => l.n));
  const nearAdded = (n: number) => [0, 1, -1, 2, -2, 3, -3].some((d) => addedNums.has(n + d));

  const content = read(file.path);
  const lines = content ? content.split('\n') : [];
  const ev = norm(evidence).slice(0, 80);
  const evidenceNear = (n: number) => {
    if (!ev) return true;
    for (let i = Math.max(0, n - 4); i <= Math.min(lines.length - 1, n + 2); i++) {
      if (norm(lines[i]).includes(ev) || ev.includes(norm(lines[i])) && norm(lines[i]).length > 10) return true;
    }
    return false;
  };

  if (!Number.isFinite(line) || !nearAdded(line) || (lines.length && !evidenceNear(line))) {
    const hit = ev ? file.added.find((l) => norm(l.text).includes(ev)) : undefined;
    if (hit) line = hit.n;
    else if (!Number.isFinite(line) || !nearAdded(line)) return { reason: t('apunta a una línea que el cambio no toca', 'points at a line the change does not touch') };
    else return { reason: t('la cita no coincide con el código', 'the quote does not match the code') };
  }

  return {
    finding: {
      id: fingerprint(file.path, `ai:${category}`, evidence || String(line)),
      source: 'ai',
      file: file.path,
      line,
      severity,
      category,
      title: String(raw.title ?? '').trim() || 'Posible problema',
      explanation: String(raw.explanation ?? '').trim(),
      fix: String(raw.fix ?? '').trim() || undefined,
      suggestion: cleanSuggestion(raw.suggestion, lines[line - 1]),
      evidence: evidence ? redactSecrets(evidence).slice(0, 200) : undefined,
      confidence: typeof raw.confidence === 'number' ? raw.confidence : undefined,
    },
  };
}

/**
 * What the second check reads, file by file: the whole function around each finding (new version,
 * "+" on the lines the change added), the definitions and usages the reviewer saw for the names in
 * it, and the findings. `ids` are the findings' global ids (h0, h1...).
 */
function verifyPrompt(items: Array<{ f: Finding; id: string }>, read: (p: string) => string | null, blocks: Map<string, Block>): string {
  const byFile = new Map<string, Array<{ f: Finding; id: string }>>();
  for (const it of items) byFile.set(it.f.file, [...(byFile.get(it.f.file) ?? []), it]);
  const out: string[] = [];
  for (const [path, list] of byFile) {
    const content = read(path);
    const block = blocks.get(path);
    const parts = [`<file path="${path}">`];
    let code = '';
    let lines: string[] = [];
    let ranges: Array<[number, number]> = [];
    if (content) {
      lines = content.split('\n');
      ranges = list.flatMap(({ f }) => enclosingRanges(lines, Math.min(lines.length - 1, Math.max(0, f.line - 1)), path));
      code = renderMarked(lines, ranges, new Set(block?.file.added.map((l) => l.n) ?? []));
      parts.push(`<code>\n${code}\n</code>`);
    }
    // the reviewer's definitions about the shown code, plus same-file ones it left out (it saw the whole file)
    const cross = partsAbout(block?.defsText ?? '', code, 'definitions');
    const defs = [cross, sameFileDefinitions(path, lines, ranges, cross)].filter(Boolean).join('\n');
    const uses = partsAbout(block?.usagesText ?? '', code, 'usages');
    if (defs) parts.push(`<definitions>\n${defs}\n</definitions>`);
    if (uses) parts.push(`<usages>\n${uses}\n</usages>`);
    for (const { f, id } of list) {
      parts.push(`<finding id="${id}">\n${f.file}:${f.line} [${f.severity}/${f.category}] ${f.title}\n${f.explanation}\nQuote: ${f.evidence ?? ''}\n</finding>`);
    }
    parts.push('</file>');
    out.push(parts.join('\n'));
  }
  return out.join('\n\n');
}

/** Splits the findings to check into groups of up to 15 (and 30k tokens), keeping each file's together when it fits. */
function verifyBatches(items: Array<{ f: Finding; id: string }>, render: (xs: Array<{ f: Finding; id: string }>) => string): Array<Array<{ f: Finding; id: string }>> {
  const sorted = [...items].sort((a, b) => (a.f.file < b.f.file ? -1 : a.f.file > b.f.file ? 1 : 0));
  const out: Array<Array<{ f: Finding; id: string }>> = [];
  for (let i = 0; i < sorted.length; i += VERIFY_BATCH) out.push(sorted.slice(i, i + VERIFY_BATCH));
  // a group too long for one call is halved until it fits (or holds one finding)
  for (let i = 0; i < out.length; i++) {
    while (out[i].length > 1 && estimateTokens(render(out[i])) > VERIFY_BATCH_TOKENS) {
      const half = Math.ceil(out[i].length / 2);
      out.splice(i + 1, 0, out[i].slice(half));
      out[i] = out[i].slice(0, half);
    }
  }
  return out;
}

export async function review(opts: ReviewOptions): Promise<ReviewResult> {
  const started = Date.now();
  const progress = opts.onProgress ?? (() => {});
  const root = repoRoot(opts.cwd);
  const config = loadConfig(root);
  if (opts.model) config.ai.model = opts.model;
  if (opts.gate) config.gate = opts.gate;
  if (opts.maxFindings) config.maxFindings = opts.maxFindings;
  if (opts.minSeverity) config.minSeverity = opts.minSeverity;
  if (opts.checkRegistry === false) config.checkRegistry = false;

  const range = resolveRange(root, opts);
  const all = parseDiff(getDiff(root, range));
  if (range.includeUntracked) {
    for (const p of untrackedFiles(root)) {
      try {
        if (statSync(join(root, p)).size > MAX_UNTRACKED_BYTES) continue;
        const c = readFileSync(join(root, p), 'utf8');
        if (!c.includes('\u0000')) all.push(untrackedAsDiff(p, c));
      } catch {}
    }
  }
  let scoped: ReviewResult['scoped'];
  if (opts.onlyFiles) {
    const keep = opts.onlyFiles;
    const kept = all.filter((f) => keep(f.path, f.status));
    scoped = { kept: kept.length, left: all.length - kept.length };
    all.splice(0, all.length, ...kept);
  }

  const skipped: string[] = [];
  const files = all.filter((f) => {
    if (f.binary || f.status === 'deleted' || matchesAny(f.path, config.ignore)) {
      skipped.push(f.path);
      return false;
    }
    return f.added.length > 0;
  });

  const cache = new Map<string, string | null>();
  const read = (p: string) => {
    if (!cache.has(p)) cache.set(p, readFileAt(root, range, p));
    return cache.get(p) ?? null;
  };

  progress(t(`Revisando ${files.length} archivos (${range.label})…`, `Reviewing ${files.length} files (${range.label})…`));
  const ruleFindings = await runRules(files, { root, readFile: read, checkRegistry: opts.dryRun ? false : config.checkRegistry, audit: opts.all }, config.disabledRules);
  // Deleted code still called elsewhere: looks at every diff, including deleted files and removal-only edits.
  if (!opts.all && !config.disabledRules.includes('removed-still-used')) {
    ruleFindings.push(...removedStillUsed(all, root, config.ignore));
  }

  const result: ReviewResult = {
    root,
    range,
    config,
    files,
    skipped,
    added: files.reduce((s, f) => s + f.added.length, 0),
    removed: files.reduce((s, f) => s + f.removedCount, 0),
    findings: [],
    hidden: [],
    suppressed: [],
    hiddenCount: 0,
    dropped: [],
    ai: null,
    aiErrors: [],
    aiStatus: 'off',
    aiMissing: false,
    aiFiles: [],
    cachedFiles: [],
    notes:[...(range.note ? [range.note] : []), ...config.warnings],
    costUsd: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    stages: { review: { calls: 0, inputTokens: 0, outputTokens: 0 }, verify: { calls: 0, inputTokens: 0, outputTokens: 0 }, request: { calls: 0, inputTokens: 0, outputTokens: 0 } },
    aiModels: [],
    durationMs: 0,
    ...(scoped ? { scoped } : {}),
    light: 'green',
    gate: config.gate,
    blocked: false,
  };

  const request = opts.request;
  const wantRequest = Boolean(request && opts.ai !== false && config.ai.provider !== 'none' && requestAllowed(config, request.source));
  if (request) {
    result.request = { source: request.source, messages: request.messages.length, chars: requestChars(request), status: 'skipped', judgedMissing: request.judgeMissing, newestAt: request.newestAt };
    if (!wantRequest) {
      result.request.why = opts.ai === false || config.ai.provider === 'none' ? 'no ai' : 'off';
      if (request.source !== 'transcript' && result.request.why === 'no ai') {
        result.notes.push(t('--task necesita una IA: no se comparó con lo pedido.', '--task needs an AI: the request was not compared.'));
      }
    }
  }

  let driver: LlmDriver | null = null;
  // Files that hold secrets or data (.env, keys, dumps, logs) are left to the rules: their content is never sent.
  const aiTargets = files.filter((f) => !isSecretFile(f.path) && (!opts.aiFiles || opts.aiFiles.has(f.path)));
  if (opts.ai !== false && (aiTargets.length || (wantRequest && all.length))) {
    try {
      driver = makeDriver(config.ai);
    } catch (err) {
      result.aiErrors.push((err as Error).message);
      result.aiStatus = 'failed';
      if (result.request && wantRequest) result.request.why = 'no ai';
    }
  }

  const budget = config.budgetUsdMonth;
  if (driver && budget !== undefined) {
    const spent = spentThisMonth();
    result.monthSpentUsd = spent;
    if (spent >= budget) {
      result.notes.push(t(`Tope mensual de US$${budget} alcanzado (llevás US$${spent.toFixed(2)}): esta revisión va solo con reglas.`, `Monthly cap of US$${budget} reached (US$${spent.toFixed(2)} so far): this review runs with rules only.`));
      driver = null;
      result.aiStatus = 'budget';
      if (result.request && wantRequest) result.request.why = 'budget';
    }
  }

  if (opts.dryRun && !driver) {
    result.dryRun = { destination: destination(config), provider: config.ai.provider, model: config.ai.model, parts: 0, files: [], left: [], secretFiles: [], cached: [], inputTokens: 0, redacted: 0, extras: [], npmLookups: config.checkRegistry };
  }

  let aiFindings: Finding[] = [];
  if (driver) {
    const llm = driver;
    result.ai = llm.name;
    const call = async (system: string, prefix: string, prompt: string, schema: Record<string, unknown>, stage: AiStage = 'review') => {
      const r = await llm.complete({ system, prefix: prefix || undefined, prompt, schema });
      if (process.env.TOLLBAR_DEBUG) {
        appendFileSync(
          process.env.TOLLBAR_DEBUG,
          `\n===== SYSTEM =====\n${system}\n===== PREFIX =====\n${prefix}\n===== PROMPT =====\n${prompt}\n===== RESPONSE =====\n${JSON.stringify(r.data, null, 2)}\n`,
          'utf8',
        );
      }
      result.calls++;
      result.costUsd += r.costUsd ?? 0;
      result.inputTokens += r.inputTokens ?? 0;
      result.outputTokens += r.outputTokens ?? 0;
      const st = result.stages[stage];
      st.calls++;
      st.inputTokens += r.inputTokens ?? 0;
      st.outputTokens += r.outputTokens ?? 0;
      if (r.model && !result.aiModels.includes(r.model)) result.aiModels.push(r.model);
      return r.data as any;
    };

    const rulesText = readRepoText(root, config.rulesFiles, 8000);
    const learnings = readRepoText(root, [config.learningsFile], 6000);
    const description = commitMessages(root, range).slice(0, 3000);
    // Same for every call of this repo: sent first so providers can cache it.
    const prefix = [
      rulesText && `<project_rules>\n${redactSecrets(rulesText)}\n</project_rules>`,
      learnings && `<learnings>\n${learnings}\n</learnings>`,
    ]
      .filter(Boolean)
      .join('\n\n');
    const system = reviewSystem(config.language);
    // Where the functions the new lines call are defined: one git grep for the whole review.
    let defIndex = new Map<string, GrepHit[]>();
    try {
      const called = new Set(aiTargets.flatMap((f) => calledNames(f).map((n) => n.name)));
      const names = [...called].slice(0, MAX_GREP_NAMES);
      defIndex = definitionIndex(grepDefinitions(root, range, names), names, config.ignore);
    } catch {
      // without it the review goes as before 0.3.18
    }
    const blocks: Block[] = aiTargets.map((f) => renderBlock(root, f, read, defIndex, config.ignore));
    // A file the AI already reviewed exactly like this (same block, prompt, rules, learnings, model) is not sent again.
    const cacheAt = opts.cache !== false && config.cache ? cacheDir(root) : undefined;
    // the verifier's prompt is part of it: a new one re-checks what an older one let through
    const verifyText = config.ai.verify ? verifySystem(config.language) : '';
    const keys = new Map(blocks.map((b) => [b.file.path, cacheKey([llm.name, config.ai.command, config.ai.baseUrl, config.ai.effort, config.ai.verify, system, prefix, verifyText, b.text])]));
    const reused = new Map<string, Finding[]>();
    if (cacheAt) {
      for (const b of blocks) {
        const hit = cacheGet(cacheAt, keys.get(b.file.path)!);
        if (hit) reused.set(b.file.path, hit);
      }
    }
    result.cachedFiles = [...reused.keys()];
    let { batches, left } = buildBatches(
      blocks.filter((b) => !reused.has(b.file.path)),
      progress,
    );
    result.aiFiles = aiTargets.map((f) => f.path);
    if (left.length) {
      result.notes.push(
        t(
          `El cambio es muy grande: ${left.length} ${left.length === 1 ? 'archivo quedó' : 'archivos quedaron'} sin revisión de IA (solo reglas): ${left.slice(0, 5).join(', ')}${left.length > 5 ? '…' : ''}`,
          `The change is very large: ${left.length} ${left.length === 1 ? 'file got' : 'files got'} no AI review (rules only): ${left.slice(0, 5).join(', ')}${left.length > 5 ? '…' : ''}`,
        ),
      );
    }

    // What was asked vs. what changed: one separate call over the whole change (src/request.ts). It is
    // not part of the per-file parts, so their cache keeps working when the request changes each turn.
    let ask: { system: string; prompt: string; key: string; summary: ChangeSummary; before: Set<string> } | undefined;
    if (wantRequest && request && result.request) {
      const before = beforeRequest(root, range, all, request.since);
      const summary = changeSummary(all, config.ignore, before);
      result.request.hash = summary.hash;
      if (result.request.chars < MIN_REQUEST_CHARS) result.request.why = 'too short';
      else if (request.lastHash === summary.hash) result.request.why = 'unchanged';
      else {
        const askSystem = requestSystem(config.language, { missing: request.judgeMissing });
        const prompt = requestPrompt(request, summary);
        ask = {
          system: askSystem,
          prompt,
          summary,
          before,
          key: cacheKey(['request', llm.name, config.ai.command, config.ai.baseUrl, config.ai.effort, config.ai.verify, askSystem, prompt]),
        };
      }
    }

    const price = knownPrice(config.ai.model, config.ai.price);
    if (budget !== undefined && price) {
      const tokens = batches.reduce((s, b) => s + estimateTokens(prefix + b.body) + 2500, 0) + (ask ? estimateTokens(ask.prompt) + 2500 : 0);
      const estimate = estimateCost(price, { input: tokens * (config.ai.verify ? 1.3 : 1), output: 4000 * batches.length });
      const left = budget - (result.monthSpentUsd ?? 0);
      if (estimate > left) {
        result.notes.push(
          t(`Esta revisión costaría ~US$${estimate.toFixed(2)} y te quedan US$${left.toFixed(2)} del tope mensual: va solo con reglas.`, `This review would cost ~US$${estimate.toFixed(2)} and you have US$${left.toFixed(2)} left this month: rules only.`),
        );
        batches = [];
        result.ai = null;
        result.aiStatus = 'budget';
        if (ask && result.request) result.request.why = 'budget';
        ask = undefined;
      }
    }
    let batchesOk = 0;
    const promptFor = (batch: Batch) => {
      const hints = ruleFindings
        .filter((f) => batch.files.some((b) => b.path === f.file))
        .map((f) => `- ${f.file}:${f.line} [${f.severity}] ${f.title}`)
        .join('\n');
      return [
        description && `<description>\n${redactSecrets(description)}\n</description>`,
        hints && `<automatic_rule_findings>\n${hints}\n</automatic_rule_findings>`,
        `Review this change (${range.label}).`,
        batch.body,
      ]
        .filter(Boolean)
        .join('\n\n');
    };

    if (opts.dryRun) {
      const prompts = batches.map(promptFor);
      const askTokens = ask ? estimateTokens(ask.system + ask.prompt) : 0;
      const inputTokens = prompts.reduce((s, p) => s + estimateTokens(system + prefix + p), 0) + askTokens;
      const dryPrice = knownPrice(config.ai.model, config.ai.price);
      const sent = prefix + prompts.join('') + (ask?.prompt ?? '');
      result.dryRun = {
        destination: destination(config),
        provider: config.ai.provider,
        model: config.ai.model,
        parts: batches.length,
        files: batches.flatMap((b) => b.files.map((f) => f.path)),
        left,
        secretFiles: files.filter((f) => isSecretFile(f.path)).map((f) => f.path),
        cached: result.cachedFiles,
        inputTokens,
        costUsd: dryPrice ? estimateCost(dryPrice, { input: inputTokens, output: 4000 * batches.length + (ask ? 1500 : 0) }) : undefined,
        redacted: (sent.match(/\[REDACTED\]/g) ?? []).length,
        extras: [...(rulesText ? config.rulesFiles.filter((f) => existsSync(join(root, f))) : []), ...(learnings ? [config.learningsFile] : [])],
        npmLookups: config.checkRegistry,
        request: ask && request ? { source: request.source, messages: request.messages.length, chars: requestChars(request), tokens: askTokens } : undefined,
        definitions: (() => {
          const sent = new Set(batches.flatMap((b) => b.files.map((f) => f.path)));
          const used = blocks.filter((b) => sent.has(b.file.path) && b.defCount);
          return used.length ? { count: used.reduce((n, b) => n + b.defCount, 0), files: [...new Set(used.flatMap((b) => b.defs))] } : undefined;
        })(),
      };
      if (opts.dumpFile) {
        writeFileSync(
          opts.dumpFile,
          [
            `===== SYSTEM =====\n${system}`,
            `===== PREFIX (project rules and learnings) =====\n${prefix}`,
            ...prompts.map((p, i) => `===== PART ${i + 1} of ${prompts.length} =====\n${p}`),
            ...(ask ? [`===== REQUEST CHECK: SYSTEM =====\n${ask.system}`, `===== REQUEST CHECK: PROMPT =====\n${ask.prompt}`] : []),
          ].join('\n\n') + '\n',
          'utf8',
        );
      }
      batches = [];
      result.ai = null;
      ask = undefined;
    }

    // The request check goes out together with the parts (after them when the AI takes one call at a time).
    let askCached: Finding[] | undefined;
    let askJob: Promise<RequestCheckResult | { error: string }> | undefined;
    let askLater: (() => Promise<RequestCheckResult | { error: string }>) | undefined;
    if (ask && request) {
      const a = ask;
      if (cacheAt) askCached = cacheGet(cacheAt, a.key);
      if (!askCached) {
        const start = () => {
          progress(t('Comparando el cambio con lo pedido…', 'Comparing the change with what was asked…'));
          return requestCheck({ call: (s, p, q, sc) => call(s, p, q, sc, 'request'), request, summary: a.summary, all, before: a.before, language: config.language, verify: config.ai.verify }).catch((err: Error) => ({ error: err.message }));
        };
        if (config.ai.concurrency > 1 || !batches.length) askJob = start();
        else askLater = start;
      }
    }

    if (batches.length) {
      const reusedNote = reused.size ? t(` (${reused.size} ya ${reused.size === 1 ? 'revisado' : 'revisados'})`, ` (${reused.size} already reviewed)`) : '';
      progress(
        t(
          `IA revisando${batches.length > 1 ? ` ${batches.length} partes` : ''} con ${llm.name}${reusedNote}…`,
          `AI reviewing${batches.length > 1 ? ` ${batches.length} parts` : ''} with ${llm.name}${reusedNote}…`,
        ),
      );
    }
    // Parts go out a few at a time (ai.concurrency); answers are read back in order so the result is stable.
    const answers: Array<{ data?: any; error?: string }> = [];
    let next = 0;
    const worker = async () => {
      while (next < batches.length) {
        const i = next++;
        try {
          answers[i] = { data: await call(system, prefix, promptFor(batches[i]), FINDINGS_SCHEMA as unknown as Record<string, unknown>) };
        } catch (err) {
          answers[i] = { error: (err as Error).message };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(config.ai.concurrency, batches.length) }, worker));
    for (const [i, batch] of batches.entries()) {
      const answer = answers[i];
      if (answer.error !== undefined) {
        result.aiErrors.push(answer.error);
        continue;
      }
      batchesOk++;
      const raw: any[] = Array.isArray(answer.data?.findings) ? answer.data.findings : [];
      for (const r of raw) {
        const v = validate(r, batch, read);
        if (v.finding) aiFindings.push(v.finding);
        else
          result.dropped.push({
            finding: { ...r, id: '', source: 'ai', title: String(r?.title ?? ''), explanation: '' } as Finding,
            reason: v.reason ?? t('inválido', 'invalid'),
            stage: 'invalid',
          });
      }
    }

    if (!opts.dryRun) {
      if (result.aiStatus === 'budget') {
        if (reused.size) result.aiStatus = 'partial';
      } else if (batches.length || reused.size) {
        result.aiStatus = batches.length && batchesOk === 0 && !reused.size ? 'failed' : batchesOk < batches.length || left.length ? 'partial' : 'ran';
      }
    }

    let verified = true;
    if (config.ai.verify && aiFindings.length) {
      progress(t(`Verificando ${aiFindings.length} hallazgos de la IA…`, `Verifying ${aiFindings.length} AI findings…`));
      const byPath = new Map(blocks.map((b) => [b.file.path, b]));
      const items = aiFindings.map((f, i) => ({ f, id: `h${i}` }));
      // More than 4 groups' worth (rare): the most severe are checked; of the rest, major and worse
      // stay with a note and minor ones go, so nothing passes unchecked without anyone knowing.
      const cap = VERIFY_BATCH * MAX_VERIFY_BATCHES;
      const ordered = [...items].sort((a, b) => SEVERITY_RANK[b.f.severity] - SEVERITY_RANK[a.f.severity]);
      const checked = new Set(ordered.slice(0, cap).map((x) => x.id));
      const unchecked = items.filter((x) => !checked.has(x.id));
      const groups = verifyBatches(items.filter((x) => checked.has(x.id)), (xs) => verifyPrompt(xs, read, byPath));
      const verdicts = new Map<string, { keep: boolean; reason: string }>();
      let nextGroup = 0;
      const verifier = async () => {
        while (nextGroup < groups.length) {
          const g = groups[nextGroup++];
          try {
            const data = await call(verifySystem(config.language), '', verifyPrompt(g, read, byPath), VERDICTS_SCHEMA as unknown as Record<string, unknown>, 'verify');
            for (const v of Array.isArray(data?.verdicts) ? data.verdicts : []) verdicts.set(String(v.id), v);
          } catch (err) {
            // that group's findings stay, and nothing is cached
            verified = false;
            result.aiErrors.push(t(`verificación: ${(err as Error).message}`, `verification: ${(err as Error).message}`));
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(config.ai.concurrency, groups.length) }, verifier));
      const skippedMajor = unchecked.filter((x) => SEVERITY_RANK[x.f.severity] >= SEVERITY_RANK.major);
      if (skippedMajor.length) {
        result.notes.push(
          t(
            `${skippedMajor.length} ${skippedMajor.length === 1 ? 'hallazgo no se verificó' : 'hallazgos no se verificaron'} dos veces (demasiados en un solo cambio).`,
            `${skippedMajor.length} ${skippedMajor.length === 1 ? 'finding was' : 'findings were'} not double-checked (too many in one change).`,
          ),
        );
      }
      aiFindings = items
        .filter(({ f, id }) => {
          if (!checked.has(id)) {
            if (SEVERITY_RANK[f.severity] >= SEVERITY_RANK.major) return true;
            result.dropped.push({ finding: f, reason: t('sin verificar: demasiados hallazgos', 'not double-checked: too many findings'), stage: 'verify' });
            return false;
          }
          const v = verdicts.get(id);
          if (v && v.keep === false) {
            result.dropped.push({ finding: f, reason: t(`verificación: ${v.reason}`, `verification: ${v.reason}`), stage: 'verify' });
            return false;
          }
          return true;
        })
        .map(({ f }) => f);
    }

    // Remember what the AI concluded for each file it was sent (after verification), so the next
    // review of the exact same change reuses it instead of paying again.
    if (cacheAt && verified) {
      for (const [i, batch] of batches.entries()) {
        if (answers[i]?.error !== undefined) continue;
        for (const f of batch.files) cachePut(cacheAt, keys.get(f.path)!, aiFindings.filter((x) => x.file === f.path));
      }
      if (batches.length) cachePrune(cacheAt);
    }
    if (!opts.dryRun) for (const found of reused.values()) aiFindings.push(...found);

    // The request findings join after the code review's own verification and cache (they have their own).
    if (ask && request && result.request) {
      if (askCached) {
        aiFindings.push(...askCached);
        result.request.status = 'checked';
      } else {
        const out = await (askJob ?? askLater!());
        if ('error' in out) {
          result.request.status = 'failed';
          result.request.why = out.error;
          const e = out.error.trim().replace(/\.$/, '');
          result.notes.push(t(`No se pudo comparar con lo pedido (${e}): el cambio se revisó igual.`, `Request check failed (${e}): the change was reviewed, but not compared with what was asked.`));
        } else {
          result.request.status = 'checked';
          aiFindings.push(...out.findings);
          result.dropped.push(...out.dropped.map((d) => ({ ...d, stage: 'request' as const })));
          if (cacheAt && out.verified) cachePut(cacheAt, ask.key, out.findings);
          for (const e of out.errors) result.notes.push(t(`Verificación de lo pedido: ${e}`, `Request check verification failed: ${e}`));
        }
      }
      const why = request.whyNoMissing;
      if (result.request.status === 'checked' && why && why !== 'nothing-new') {
        const reason = {
          background: t('el agente todavía tiene trabajo corriendo', 'the agent still has work running'),
          plan: t('la sesión está en modo plan', 'the session is in plan mode'),
          'many-repos': t('la sesión cambió varios repos', 'the session changed several repos'),
          partial: t('la conversación es demasiado larga para leerla entera', 'the conversation was too long to read back'),
        }[why];
        result.notes.push(t(`Lo pedido se comparó solo para cambios no pedidos: ${reason}.`, `The request was compared only for unrequested changes: ${reason}.`));
      }
    }
  }

  // merge + dedupe: a rule finding beats an AI finding on the same spot
  const merged: Finding[] = [];
  const seen = new Set<string>();
  for (const f of [...ruleFindings, ...aiFindings]) {
    if (seen.has(f.id)) continue;
    if (
      f.source === 'ai' &&
      !isRequestFinding(f) &&
      merged.some((m) => m.source === 'rule' && m.file === f.file && Math.abs(m.line - f.line) <= 1 && (m.category === f.category || m.severity === f.severity))
    ) {
      result.dropped.push({ finding: f, reason: t('ya lo reporta una regla', 'a rule already reports it'), stage: 'rule' });
      continue;
    }
    seen.add(f.id);
    merged.push(f);
  }

  // learnings: findings someone already marked as false alarms
  const learned = loadLearnings(root, config.learningsFile);
  for (let i = merged.length - 1; i >= 0; i--) {
    if (isSuppressed(merged[i], learned)) {
      result.suppressed.push(merged[i]);
      merged.splice(i, 1);
    }
  }
  if (result.suppressed.length) {
    result.notes.push(
      t(`${result.suppressed.length} ${result.suppressed.length === 1 ? 'hallazgo no se muestra porque está' : 'hallazgos no se muestran porque están'} en ${config.learningsFile}.`, `${result.suppressed.length} ${result.suppressed.length === 1 ? 'finding is hidden because it is' : 'findings are hidden because they are'} in ${config.learningsFile}.`),
    );
  }

  merged.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      (a.source === 'rule' ? -1 : 1) - (b.source === 'rule' ? -1 : 1) ||
      (b.confidence ?? 0) - (a.confidence ?? 0),
  );

  const topRank = merged.length ? SEVERITY_RANK[merged[0].severity] : -1;
  result.light = topRank >= SEVERITY_RANK.major ? 'red' : topRank >= SEVERITY_RANK.minor ? 'yellow' : 'green';
  result.blocked = config.gate !== 'none' && topRank >= SEVERITY_RANK[config.gate];
  const aiWanted = opts.ai !== false && config.ai.provider !== 'none';
  result.aiMissing = Boolean(opts.requireAi ?? config.requireAi) && aiWanted && ['failed', 'budget', 'partial'].includes(result.aiStatus);
  if (result.aiMissing) {
    result.notes.push(
      t(
        'require_ai está activo y la IA no revisó todo el cambio: sale con código 4.',
        'require_ai is on and the AI did not review the whole change: exiting with code 4.',
      ),
    );
  }

  // Anything major or worse is always shown (it is what blocks a deploy); the cap only trims minor noise.
  const visible = merged.filter((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK[config.minSeverity]);
  const serious = visible.filter((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK.major);
  const rest = visible.filter((f) => SEVERITY_RANK[f.severity] < SEVERITY_RANK.major);
  const room = Math.max(0, config.maxFindings - serious.length);
  result.findings = [...serious, ...rest.slice(0, room)];
  result.hidden = rest.slice(room);
  result.hiddenCount = result.hidden.length;
  if (result.costUsd > 0) result.monthSpentUsd = recordSpend(result.costUsd);
  result.durationMs = Date.now() - started;
  return result;
}
