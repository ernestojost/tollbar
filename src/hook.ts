import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { git, hasLocalChanges, repoRoot, verify } from './git.ts';
import { appendHistory } from './history.ts';
import { codePrompt, notDonePrompt, renderText, requestNotice, sevLabel } from './report.ts';
import { review, type ReviewResult } from './review.ts';
import { acquireStopLock, loadSession, repoEntry, saveSession, sessionBase, setRepoEntry, type SessionState } from './session.ts';
import { candidateRoots, fileIsMine, pathKey, scanTranscript, type Scan } from './attribution.ts';
import { normalizeStop, type StopContext, type StopInput } from './stopinput.ts';
import { loadConfig } from './config.ts';
import { isRequestFinding, requestAllowed, requestFromTranscript, type RequestInput } from './request.ts';
import { SEVERITY_RANK, type Finding, type Severity } from './types.ts';
import { t } from './i18n.ts';
import { hookManager, managerCalls, managerFile, managerSnippet } from './managers.ts';

/**
 * Claude Code Stop hook: when the agent is about to say "done", review what it left uncommitted.
 * If something major or worse shows up, block the stop and hand the findings back to the agent.
 * Docs: https://code.claude.com/docs/en/hooks (Stop: decision "block" + reason; stop_hook_active).
 */
/** What the agent sends on stdin when it is about to finish: Claude Code, Codex or Cursor (see stopinput.ts). */
export type HookInput = StopInput;

export interface HookDecision {
  block: boolean;
  /** For the agent: what to fix, and what looks asked for and not done. */
  reason?: string;
  /** For the person, never the agent (systemMessage): changes nobody asked for. */
  notice?: string;
  result?: ReviewResult;
  /** One per repo reviewed, findings in the order the numbers above use (for "tollbar ignore <n>"). */
  saved?: ReviewResult[];
  skipped?: string;
}

const SKIP_DIRS = new Set(['node_modules', 'vendor', 'dist', 'build', '.next']);
const RECENT_MINUTES = 60;

/** Git repos right under a workspace folder (one or two levels), e.g. ~/Proyectos/app or ~/Proyectos/juegos/app. */
export function reposUnder(dir: string): string[] {
  const out: string[] = [];
  const visit = (d: string, depth: number) => {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const p = join(d, name);
      try {
        if (!statSync(p).isDirectory()) continue;
      } catch {
        continue;
      }
      if (existsSync(join(p, '.git'))) out.push(p);
      else if (depth < 2) visit(p, depth + 1);
    }
  };
  visit(dir, 1);
  return out.slice(0, 300);
}

/** Whether any uncommitted file in the repo was touched in the last minutes (so it's this session's work). */
export function changedRecently(root: string, minutes: number): boolean {
  const since = Date.now() - minutes * 60_000;
  const status = git(root, ['status', '--porcelain', '--untracked-files=normal'], true);
  for (const line of status.split('\n')) {
    const path = line.slice(3).trim().replace(/^"|"$/g, '').split(' -> ').pop();
    if (!path) continue;
    try {
      if (statSync(join(root, path)).mtimeMs >= since) return true;
    } catch {
      // deleted file: it doesn't tell us when the work happened
    }
  }
  return false;
}

/** Stops in a row that may send the agent back, for agents that don't say it's already a second round. */
const MAX_BLOCKS_IN_A_ROW = 3;
/** A second hook for the same stop that starts after the first one finished. */
const SAME_STOP_MS = 15_000;

/** stop_scope from the config of the folder the session works in; TOLLBAR_STOP_SCOPE wins. */
function stopScope(dir: string): 'session' | 'all' {
  const env = process.env.TOLLBAR_STOP_SCOPE?.trim().toLowerCase();
  if (env === 'all' || env === 'session') return env;
  try {
    return loadConfig(dir).stopScope;
  } catch {
    return 'session'; // a broken config: the review below reports it
  }
}

export async function claudeStop(input: HookInput, opts: { ai: boolean; gate: Severity; checkRegistry?: false }): Promise<HookDecision> {
  const ctx = normalizeStop(input);
  // Already continuing because of us once: let it stop, never loop.
  if (ctx.loop) return { block: false, skipped: 'stop_hook_active' };
  if (ctx.status !== 'completed') return { block: false, skipped: `status: ${ctx.status}` };
  const lock = ctx.sessionId ? acquireStopLock(ctx.sessionId) : { release() {} };
  // The same stop is already being reviewed by another hook (the plugin and a settings entry): stay quiet.
  if (!lock) return { block: false, skipped: 'otra revisión de este mismo Stop en curso' };
  try {
    return await stopReview(input, ctx, opts);
  } finally {
    lock.release();
  }
}

async function stopReview(input: HookInput, ctx: StopContext, opts: { ai: boolean; gate: Severity; checkRegistry?: false }): Promise<HookDecision> {
  const cwd = ctx.cwd;
  const session = ctx.sessionId ? loadSession(ctx.sessionId) : undefined;
  if (session && ctx.turnKey && session.lastStop?.key === ctx.turnKey && Date.now() - session.lastStop.at < SAME_STOP_MS) {
    return { block: false, skipped: 'este Stop ya se revisó' };
  }
  let single: string | undefined;
  try {
    single = repoRoot(cwd);
  } catch {
    // not inside a repo: a workspace folder, handled below
  }
  const repos = single ? [single] : reposUnder(cwd);

  // Which files are this session's: read from the Claude Code transcript. Without it (another agent,
  // an old Claude Code, stop_scope: all), every uncommitted change counts, as before.
  let scan: Scan | undefined;
  if (session && ctx.transcriptPath && (ctx.agent === 'claude' || ctx.agent === 'unknown') && stopScope(single ?? cwd) === 'session') {
    const read = scanTranscript(ctx.transcriptPath, session.scan, { repos: single ? undefined : repos });
    if (read.ok) scan = read;
  }
  const touched = new Set(session?.touched ?? []);
  const mineNow: string[] = [];

  // What to review in each repo: what the agent committed this session (if anything) plus what is uncommitted.
  const plans: Array<{ root: string; since?: { base: string; commits: number } }> = [];
  // A workspace folder with many repos: the ones this session touched.
  for (const root of scan && !single ? candidateRoots(repos, scan, touched) : repos) {
    const since = session ? sessionBase(root, session) : undefined;
    if (since || (hasLocalChanges(root) && (single || scan || changedRecently(root, RECENT_MINUTES)))) plans.push({ root, since });
  }
  const remember = (next: SessionState) => {
    if (!session) return;
    if (scan) {
      next.scan = scan.next;
      next.touched = [...touched, ...mineNow.filter((p) => !touched.has(p))];
    }
    saveSession(ctx.sessionId, next);
  };
  if (!plans.length) {
    // Start counting from here when there is no start point yet (no SessionStart hook: an older
    // install), or when HEAD moved to commits that aren't this session's (a branch switch, a pull):
    // the next Stop then sees exactly what gets committed from now on.
    const head = single && session ? verify(single, 'HEAD') : '';
    if (session) {
      const next = { ...session, repos: { ...session.repos } };
      const moved = Boolean(single && head && repoEntry(session, single)?.reviewedHead !== head);
      if (moved) setRepoEntry(next, single!, { reviewedHead: head, at: Date.now() });
      if (scan || moved) remember(next);
    }
    return { block: false, skipped: 'no hay cambios sin commitear' };
  }

  // What the person asked, read once from the conversation: only with the AI hook, only from a Claude
  // Code transcript, and only where the settings allow reading it (request_check; by default only
  // when the AI is Claude Code itself).
  let request: RequestInput | undefined;
  if (opts.ai && ctx.agent !== 'codex' && ctx.agent !== 'cursor') {
    try {
      if (requestAllowed(loadConfig(plans[0].root), 'transcript')) request = requestFromTranscript(input, session, { repos: plans.length, root: plans[0].root });
    } catch {
      // a broken config: the review below reports it; the request check just doesn't happen
    }
  }

  const blocking: ReviewResult[] = [];
  const notices: Array<{ root: string; findings: Finding[]; number: (f: Finding) => number }> = [];
  const saved: ReviewResult[] = [];
  let last: ReviewResult | undefined;
  const handedBack = new Set(session?.handedBack ?? []);
  let requestChecked = Boolean(request);
  let scoped = false;
  for (const { root, since } of plans) {
    const head = verify(root, 'HEAD');
    const reviewedAt = Date.now();
    const rootKey = pathKey(root);
    const onlyFiles = scan
      ? (p: string) => {
          const abs = join(root, p);
          const v = fileIsMine(abs, scan!, touched, { rootKey, mode: single ? 'single' : 'workspace' });
          if (v === 'mine') mineNow.push(pathKey(abs));
          return v === 'mine' || (v === 'unknown' && Boolean(single));
        }
      : undefined;
    const range = since
      ? {
          since: since.base,
          label: t(
            `trabajo de esta sesión (${since.commits} ${since.commits === 1 ? 'commit' : 'commits'}${hasLocalChanges(root) ? ' + sin commitear' : ''})`,
            `this session's work (${since.commits} ${since.commits === 1 ? 'commit' : 'commits'}${hasLocalChanges(root) ? ' + uncommitted' : ''})`,
          ),
        }
      : { uncommitted: true };
    const prior = session ? repoEntry(session, root) : undefined;
    const result = await review({
      cwd: root,
      ...range,
      ai: opts.ai,
      gate: opts.gate,
      maxFindings: 10,
      checkRegistry: opts.checkRegistry,
      request: request && { ...request, lastHash: prior?.requestHash },
      onlyFiles,
    });
    const checked = result.request?.status === 'checked';
    if (session && head) setRepoEntry(session, root, { reviewedHead: head, at: reviewedAt, requestHash: checked ? result.request!.hash : prior?.requestHash });
    // Nothing here was this session's work (another session's commits or edits): not reviewed, not shown.
    if (result.scoped && result.scoped.kept === 0) continue;
    if (result.scoped?.left) scoped = true;
    appendHistory(result, 'hook');
    last = result;
    if (request && !checked) requestChecked = false;

    // Each problem is handed back once per session: if the agent explained it away, it doesn't come back every turn.
    const fresh = [...result.findings, ...result.hidden.filter((f) => f.category === 'unrequested')].filter((f) => !handedBack.has(f.id));
    // Changes nobody asked for never go to the agent: it would undo them on its own, and whether they
    // stay is the person's call. Everything else goes back when something reaches the gate.
    const toAgent = [...fresh.filter((f) => !isRequestFinding(f)), ...fresh.filter((f) => f.category === 'not-done')];
    const blocks = toAgent.some((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK[opts.gate]);
    const forPerson = fresh.filter((f) => f.category === 'unrequested' || (f.category === 'not-done' && !blocks));
    const first = [...(blocks ? toAgent : []), ...forPerson];
    const order = [...first, ...result.findings.filter((f) => !first.includes(f))];
    const kept = { ...result, findings: order };
    saved.push(kept);
    if (blocks) {
      for (const f of toAgent) handedBack.add(f.id);
      blocking.push({ ...result, findings: toAgent });
    }
    if (forPerson.length) {
      for (const f of forPerson) handedBack.add(f.id);
      notices.push({ root, findings: forPerson, number: (f) => order.indexOf(f) + 1 });
    }
  }

  // Agents that don't say "this is already a second round" (Cursor, unknown ones): after a few stops
  // in a row that sent the agent back, tell the person instead of sending it back again.
  const brake = (ctx.agent === 'cursor' || ctx.agent === 'unknown') && (session?.blocks ?? 0) >= MAX_BLOCKS_IN_A_ROW;
  const willBlock = blocking.length > 0 && !brake;
  if (session) {
    const next: SessionState = { ...session, handedBack: [...handedBack], blocks: willBlock ? (session.blocks ?? 0) + 1 : 0 };
    // Messages up to here have been compared: from now on only newer ones are "current".
    if (request && requestChecked && request.newestAt) next.requestAt = request.newestAt;
    if (ctx.turnKey) next.lastStop = { at: Date.now(), key: ctx.turnKey };
    remember(next);
  }

  const many = plans.length > 1;
  const notice =
    notices
      .map((n) => {
        const text = requestNotice(n.findings, n.number);
        return many && text ? `${t(`En ${n.root}:`, `In ${n.root}:`)}\n${text}` : text;
      })
      .filter(Boolean)
      .join('\n\n') || undefined;
  if (!blocking.length) return { block: false, notice, result: saved[0] ?? last, saved, ...(saved.length ? {} : { skipped: 'ningún cambio es de esta sesión' }) };

  const committed = plans.some((p) => p.since);
  const anyCode = blocking.some((r) => r.findings.some((f) => !isRequestFinding(f)));
  const body = (r: ReviewResult) => {
    const code = r.findings.filter((f) => !isRequestFinding(f));
    const notDone = r.findings.filter((f) => f.category === 'not-done');
    const parts = [codePrompt(code)];
    if (notDone.length) {
      const lead = code.length ? t('También comparó lo que pidió el usuario con los cambios. ', 'It also compared what the user asked with the changes. ') : '';
      parts.push(lead + notDonePrompt(notDone, code.length));
    }
    return parts.filter(Boolean).join('\n\n');
  };
  const reason = [
    !anyCode
      ? t('tollbar comparó lo que pidió el usuario con los cambios de esta sesión.', "tollbar compared what the user asked with this session's changes.")
      : committed
        ? t(`tollbar revisó el trabajo de esta sesión (lo commiteado y lo que no) y encontró problemas que hay que resolver antes de terminar:`, `tollbar reviewed this session's work (committed and not) and found problems to fix before finishing:`)
        : scoped
          ? t(`tollbar revisó los archivos que cambió esta sesión y encontró problemas que hay que resolver antes de terminar:`, `tollbar reviewed the files this session changed and found problems to fix before finishing:`)
          : t(`tollbar revisó los cambios sin commitear y encontró problemas que hay que resolver antes de terminar:`, `tollbar reviewed the uncommitted changes and found problems to fix before finishing:`),
    ...blocking.flatMap((r) => ['', ...(many ? [t(`En ${r.root}:`, `In ${r.root}:`)] : []), body(r)]),
    '',
    t(
      'Arreglá los que sean reales. Si alguno te parece una falsa alarma, no lo ignores por tu cuenta: explicale al usuario por qué en tu respuesta, y él decide si lo anota con "tollbar ignore".',
      'Fix the real ones. If one looks like a false alarm, do not ignore it on your own: explain why to the user in your reply, and they decide whether to record it with "tollbar ignore".',
    ),
  ].join('\n');
  const firstBlocking = saved.find((r) => r.root === blocking[0].root) ?? blocking[0];
  if (brake) {
    // Shown to the person instead: the agent was already sent back several times in a row.
    const told = t(
      `tollbar no le devuelve más hallazgos al agente en esta ronda (ya lo hizo ${MAX_BLOCKS_IN_A_ROW} veces seguidas). Para verlos: tollbar review --uncommitted.`,
      `tollbar won't send more findings back to the agent this round (it already did ${MAX_BLOCKS_IN_A_ROW} times in a row). To see them: tollbar review --uncommitted.`,
    );
    return { block: false, notice: [notice, told].filter(Boolean).join('\n\n'), result: firstBlocking, saved };
  }
  return { block: true, reason, notice, result: firstBlocking, saved };
}

const HOOK_MARK = 'tollbar hook claude-stop';

function hookRoot(cwd: string): string {
  try {
    return repoRoot(cwd);
  } catch {
    return cwd; // a workspace folder with several repos inside: install there
  }
}

/** Where the Claude Code Stop hook lives: .claude/settings.json (shared) or settings.local.json (personal). */
export function claudeSettingsPath(cwd: string, local: boolean): string {
  return join(hookRoot(cwd), '.claude', local ? 'settings.local.json' : 'settings.json');
}

function readSettings(path: string): any {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(t(`${path} no es JSON válido; no lo toco.`, `${path} is not valid JSON; leaving it alone.`));
  }
}

const SESSION_MARK = 'tollbar hook session-start';
const isTollbarEntry = (h: any) => typeof h?.command === 'string' && (h.command.startsWith(HOOK_MARK) || h.command.startsWith(SESSION_MARK));

function findEntry(settings: any, event: string, mark: string): any {
  const list = settings?.hooks?.[event];
  for (const group of Array.isArray(list) ? list : []) {
    const h = Array.isArray(group?.hooks) ? group.hooks.find((x: any) => typeof x?.command === 'string' && x.command.startsWith(mark)) : undefined;
    if (h) return h;
  }
  return undefined;
}

/**
 * tollbar's Stop hook in one Claude Code settings file, if it is there. `session`: the SessionStart
 * hook is there too (installs before 0.3.8 lack it, and then Stop only sees uncommitted work).
 */
export function claudeHookIn(path: string): { ai: boolean; session: boolean } | undefined {
  let settings: any;
  try {
    settings = readSettings(path);
  } catch {
    return undefined;
  }
  const h = findEntry(settings, 'Stop', HOOK_MARK);
  return h ? { ai: /\s--ai\b/.test(h.command), session: Boolean(findEntry(settings, 'SessionStart', SESSION_MARK)) } : undefined;
}

/** Puts `entry` in settings.hooks[event], replacing tollbar's earlier entry (marked by `mark`) if there is one. */
function upsertEntry(settings: any, event: string, mark: string, entry: Record<string, unknown>): boolean {
  settings.hooks ??= {};
  settings.hooks[event] ??= [];
  let replaced = false;
  for (const group of settings.hooks[event]) {
    for (const [i, h] of (group.hooks ?? []).entries()) {
      if (typeof h.command === 'string' && h.command.startsWith(mark)) {
        group.hooks[i] = entry;
        replaced = true;
      }
    }
  }
  if (!replaced) settings.hooks[event].push({ hooks: [entry] });
  return replaced;
}

/**
 * Adds (or updates) the Stop hook in .claude/settings.json (or settings.local.json), plus a
 * SessionStart hook that notes when each session begins, so Stop also sees what the agent committed.
 */
export function installHook(cwd: string, opts: { ai: boolean; local: boolean }): { path: string; command: string; replaced: boolean } {
  const path = claudeSettingsPath(cwd, opts.local);
  const settings: any = readSettings(path);
  const command = `${HOOK_MARK}${opts.ai ? ' --ai' : ''}`;
  const replaced = upsertEntry(settings, 'Stop', HOOK_MARK, { type: 'command', command, timeout: opts.ai ? 300 : 60 });
  upsertEntry(settings, 'SessionStart', SESSION_MARK, { type: 'command', command: SESSION_MARK, timeout: 10 });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { path, command, replaced };
}

/**
 * Takes tollbar's hooks (Stop and SessionStart) out of .claude/settings.json (or settings.local.json).
 * Every other hook and setting stays as it was; a file left empty (tollbar created it) is deleted.
 */
export function uninstallHook(cwd: string, opts: { local: boolean }): { path: string; removed: number; deleted: boolean } {
  const path = claudeSettingsPath(cwd, opts.local);
  if (!existsSync(path)) return { path, removed: 0, deleted: false };
  const settings: any = readSettings(path);
  let removed = 0;
  for (const event of ['Stop', 'SessionStart']) {
    const list = settings?.hooks?.[event];
    if (!Array.isArray(list)) continue;
    let here = 0;
    const groups = list
      .map((group: any) => {
        if (!Array.isArray(group?.hooks)) return group;
        const kept = group.hooks.filter((h: any) => !isTollbarEntry(h));
        here += group.hooks.length - kept.length;
        return kept.length === group.hooks.length ? group : { ...group, hooks: kept };
      })
      .filter((group: any) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
    if (!here) continue;
    removed += here;
    if (groups.length) settings.hooks[event] = groups;
    else delete settings.hooks[event];
  }
  if (!removed) return { path, removed: 0, deleted: false };
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  if (!Object.keys(settings).length) {
    rmSync(path);
    return { path, removed, deleted: true };
  }
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { path, removed, deleted: false };
}


// ---------------------------------------------------------------------------
// Codex and Cursor: the same Stop review, wired into their own hook files.
// Codex: https://developers.openai.com/codex/hooks (same events and answer as Claude Code).
// Cursor: https://cursor.com/docs/hooks (camelCase events, flat entries, loop_limit).

export type AgentTarget = 'codex' | 'cursor';

/** Where the agent's hooks file is: the project's (.codex/ or .cursor/) or the user's (~/.codex, ~/.cursor). */
export function agentHooksPath(target: AgentTarget, cwd: string, global: boolean): string {
  if (target === 'codex') return global ? join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'hooks.json') : join(hookRoot(cwd), '.codex', 'hooks.json');
  return global ? join(homedir(), '.cursor', 'hooks.json') : join(hookRoot(cwd), '.cursor', 'hooks.json');
}

const CURSOR_EVENTS = { stop: 'stop', start: 'sessionStart' } as const;

function cursorEntries(settings: any, event: string): any[] {
  const list = settings?.hooks?.[event];
  return Array.isArray(list) ? list : [];
}

/** tollbar's Stop hook in a Codex or Cursor hooks file, if it is there. */
export function agentHookIn(target: AgentTarget, path: string): { ai: boolean } | undefined {
  let settings: any;
  try {
    settings = readSettings(path);
  } catch {
    return undefined;
  }
  const h =
    target === 'codex'
      ? findEntry(settings, 'Stop', HOOK_MARK)
      : cursorEntries(settings, CURSOR_EVENTS.stop).find((x: any) => typeof x?.command === 'string' && x.command.startsWith(HOOK_MARK));
  return h ? { ai: /\s--ai\b/.test(h.command) } : undefined;
}

/**
 * Adds (or updates) tollbar's Stop and session-start hooks in Codex's or Cursor's hooks file. Every
 * other hook stays as it was. Cursor gets loop_limit 1: tollbar sends the agent back at most once a turn.
 */
export function installAgentHook(target: AgentTarget, cwd: string, opts: { ai: boolean; global: boolean }): { path: string; command: string; replaced: boolean } {
  const path = agentHooksPath(target, cwd, opts.global);
  const settings: any = readSettings(path);
  const command = `${HOOK_MARK}${opts.ai ? ' --ai' : ''}`;
  const timeout = opts.ai ? 300 : 60;
  let replaced: boolean;
  if (target === 'codex') {
    replaced = upsertEntry(settings, 'Stop', HOOK_MARK, { type: 'command', command, timeout, statusMessage: 'tollbar: reviewing the changes' });
    upsertEntry(settings, 'SessionStart', SESSION_MARK, { type: 'command', command: SESSION_MARK, timeout: 10 });
  } else {
    settings.version ??= 1;
    settings.hooks ??= {};
    const put = (event: string, mark: string, entry: Record<string, unknown>): boolean => {
      const list = cursorEntries(settings, event).filter((x: any) => !(typeof x?.command === 'string' && x.command.startsWith(mark)));
      const had = list.length !== cursorEntries(settings, event).length;
      settings.hooks[event] = [...list, entry];
      return had;
    };
    replaced = put(CURSOR_EVENTS.stop, HOOK_MARK, { command, timeout, loop_limit: 1 });
    put(CURSOR_EVENTS.start, SESSION_MARK, { command: SESSION_MARK, timeout: 10 });
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { path, command, replaced };
}

/** Takes tollbar's hooks out of Codex's or Cursor's hooks file; a file left with nothing else is deleted. */
export function uninstallAgentHook(target: AgentTarget, cwd: string, opts: { global: boolean }): { path: string; removed: number; deleted: boolean } {
  const path = agentHooksPath(target, cwd, opts.global);
  if (!existsSync(path)) return { path, removed: 0, deleted: false };
  const settings: any = readSettings(path);
  let removed = 0;
  if (target === 'codex') {
    for (const event of ['Stop', 'SessionStart']) {
      const list = settings?.hooks?.[event];
      if (!Array.isArray(list)) continue;
      const groups = list
        .map((group: any) => {
          if (!Array.isArray(group?.hooks)) return group;
          const kept = group.hooks.filter((h: any) => !isTollbarEntry(h));
          removed += group.hooks.length - kept.length;
          return kept.length === group.hooks.length ? group : { ...group, hooks: kept };
        })
        .filter((group: any) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
      if (groups.length) settings.hooks[event] = groups;
      else delete settings.hooks[event];
    }
  } else {
    for (const event of Object.values(CURSOR_EVENTS)) {
      const list = cursorEntries(settings, event);
      const kept = list.filter((h: any) => !isTollbarEntry(h));
      removed += list.length - kept.length;
      if (kept.length) settings.hooks[event] = kept;
      else if (settings.hooks) delete settings.hooks[event];
    }
  }
  if (!removed) return { path, removed: 0, deleted: false };
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  const left = Object.keys(settings).filter((k) => !(target === 'cursor' && k === 'version'));
  if (!left.length) {
    rmSync(path);
    return { path, removed, deleted: true };
  }
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { path, removed, deleted: false };
}

// ---------------------------------------------------------------------------
// git pre-push hook: review what is about to leave the machine, without any connection to the remote.
// Works with any remote (company GitHub, GitLab, Bitbucket, a bare repo): git hands the hook the refs.

const GIT_HOOK_MARK = '# tollbar pre-push hook';
const ZERO_SHA = /^0+$/;

export interface PushRef {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

/** git writes one line per ref to the hook's stdin: <local ref> <local sha> <remote ref> <remote sha>. */
export function parsePushRefs(stdin: string): PushRef[] {
  return stdin
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length === 4)
    .map(([localRef, localSha, remoteRef, remoteSha]) => ({ localRef, localSha, remoteRef, remoteSha }));
}

/** What the pushed commits should be compared against: the remote's tip, or the branch they fork from. */
export function pushBase(root: string, ref: PushRef, remote = 'origin'): string | undefined {
  if (!ZERO_SHA.test(ref.remoteSha) && verify(root, ref.remoteSha)) return ref.remoteSha;
  const candidates: string[] = [];
  // `git push origin HEAD:main` hands the hook "HEAD" as the local ref, so only a real branch has an upstream.
  if (ref.localRef.startsWith('refs/heads/')) candidates.push(`${ref.localRef.slice('refs/heads/'.length)}@{upstream}`);
  candidates.push(`${remote}/${ref.remoteRef.replace(/^refs\/heads\//, '')}`, `${remote}/HEAD`, 'origin/HEAD', 'origin/main', 'origin/master');
  for (const candidate of candidates) {
    if (verify(root, candidate)) return candidate;
  }
  return undefined;
}

/**
 * The refs to review when git's list doesn't arrive on stdin: the pre-commit framework passes them in
 * PRE_COMMIT_* variables, and a hook manager set up without stdin passes nothing (then: the current
 * branch, against what it forks from).
 */
export function fallbackPushRefs(root: string, env: NodeJS.ProcessEnv = process.env): PushRef[] {
  const zero = '0'.repeat(40);
  const asBranch = (ref: string | undefined) => (!ref ? undefined : ref.startsWith('refs/') ? ref : `refs/heads/${ref}`);
  if (env.PRE_COMMIT_TO_REF) {
    const local = asBranch(env.PRE_COMMIT_LOCAL_BRANCH) ?? 'HEAD';
    const remoteRef = asBranch(env.PRE_COMMIT_REMOTE_BRANCH) ?? (local.startsWith('refs/heads/') ? local : 'refs/heads/HEAD');
    return [{ localRef: local, localSha: env.PRE_COMMIT_TO_REF, remoteRef, remoteSha: env.PRE_COMMIT_FROM_REF || zero }];
  }
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD'], true).trim();
  if (!head) return [];
  const branch = git(root, ['symbolic-ref', '-q', 'HEAD'], true).trim();
  return [{ localRef: branch || 'HEAD', localSha: head, remoteRef: branch || 'refs/heads/HEAD', remoteSha: zero }];
}

export async function prePush(
  stdin: string,
  opts: { cwd: string; ai: boolean; gate: Severity; remote?: string },
): Promise<{ blocked: boolean; results: ReviewResult[] }> {
  const root = repoRoot(opts.cwd);
  const given = parsePushRefs(stdin);
  // Branch pushes only (tags and deletions carry no new code to review).
  const refs = (given.length ? given : fallbackPushRefs(root)).filter((r) => r.remoteRef.startsWith('refs/heads/') && !ZERO_SHA.test(r.localSha));
  const remote = opts.remote ?? process.env.PRE_COMMIT_REMOTE_NAME;
  const results: ReviewResult[] = [];
  const color = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
  for (const ref of refs) {
    const branch = ref.remoteRef.replace(/^refs\/heads\//, '');
    const base = pushBase(root, ref, remote);
    const label = t(`push de ${branch}`, `push of ${branch}`);
    const result = await review({
      cwd: root,
      ...(base ? { base, head: ref.localSha, label } : { commit: ref.localSha }),
      ai: opts.ai,
      gate: opts.gate,
      onProgress: (m) => process.stderr.write(`${m}\n`),
    });
    appendHistory(result, 'pre-push');
    process.stderr.write(renderText(result, color) + '\n');
    results.push(result);
  }
  const blocked = results.some((r) => r.blocked);
  if (blocked) {
    process.stderr.write(
      t(
        '\nPush frenado por tollbar. Arreglalo y volvé a hacer push; si es una falsa alarma: tollbar ignore <n>. Para pushear igual esta vez: git push --no-verify\n',
        '\nPush stopped by tollbar. Fix it and push again; if it is a false alarm: tollbar ignore <n>. To push anyway this once: git push --no-verify\n',
      ),
    );
  }
  return { blocked, results };
}

/** The two git hooks tollbar can install. */
export type GitHookName = 'pre-push' | 'pre-commit';

const GIT_HOOK_MARKS: Record<GitHookName, string> = {
  'pre-push': GIT_HOOK_MARK,
  'pre-commit': '# tollbar pre-commit hook',
};

/** The hook file git runs for this repo (honours core.hooksPath). */
export function gitHookPath(root: string, name: GitHookName = 'pre-push'): string {
  return join(resolve(root, git(root, ['rev-parse', '--git-path', 'hooks']).trim()), name);
}

export interface GitHookState {
  path: string;
  /** none: no hook · tollbar: ours · foreign: someone else's (maybe calling tollbar from a line they added). */
  state: 'none' | 'tollbar' | 'foreign';
  ai: boolean;
  /** A foreign hook that runs `tollbar hook <name>` from a line someone added by hand, or through a hook manager. */
  manual: boolean;
  /** The hook manager's file that runs tollbar (.husky/pre-push, lefthook.yml, .pre-commit-config.yaml). */
  via?: string;
}

export type PrePushState = GitHookState;

export function gitHookState(root: string, name: GitHookName): GitHookState {
  const path = gitHookPath(root, name);
  if (!existsSync(path)) return { path, state: 'none', ai: false, manual: false };
  const text = readFileSync(path, 'utf8');
  const call = new RegExp(`tollbar hook ${name}([^\\n]*)`).exec(text);
  const ai = Boolean(call && /\s--ai\b/.test(call[1]));
  if (text.includes(GIT_HOOK_MARKS[name])) return { path, state: 'tollbar', ai, manual: false };
  const m = hookManager(root, hooksPathOf(root));
  const viaManager = m && managerCalls(root, m, name);
  if (m && viaManager) return { path, state: 'foreign', ai: viaManager.ai, manual: true, via: managerFile(m, name) };
  return { path, state: 'foreign', ai, manual: Boolean(call) };
}

function hooksPathOf(root: string): string | undefined {
  return git(root, ['config', '--get', 'core.hooksPath'], true).trim() || undefined;
}

/** For a repo whose hook isn't tollbar's: the snippet for its hook manager, or a line to add to the hook. */
export function foreignHookHelp(root: string, name: GitHookName, path: string, ai: boolean): string {
  const m = hookManager(root, hooksPathOf(root));
  if (m) return managerSnippet(m, name, ai);
  const command = `tollbar hook ${name}${ai ? ' --ai' : ''}`;
  return t(
    `Ya hay un hook ${name} en ${path} que no es de tollbar; no lo piso. Para sumar tollbar, agregale esta línea:\n  ${command} || exit 1`,
    `There is already a ${name} hook in ${path} that isn't tollbar's; leaving it alone. To add tollbar, append this line:\n  ${command} || exit 1`,
  );
}

export function prePushState(root: string): GitHookState {
  return gitHookState(root, 'pre-push');
}

/** What tollbar has installed in this repo: the git hooks, the Claude Code Stop hook (and where), the AGENTS.md block. */
export interface HookState {
  prePush: GitHookState;
  preCommit: GitHookState;
  claude: Array<{ path: string; local: boolean; ai: boolean; session: boolean }>;
  /** tollbar's block in AGENTS.md, for coding agents that read that file. */
  agents: AgentsState;
  /** core.hooksPath, when the repo sends its hooks somewhere other than .git/hooks. */
  hooksPath?: string;
}

export function hookState(root: string): HookState {
  const claude: HookState['claude'] = [];
  for (const local of [false, true]) {
    const path = join(root, '.claude', local ? 'settings.local.json' : 'settings.json');
    const h = claudeHookIn(path);
    if (h) claude.push({ path, local, ai: h.ai, session: h.session });
  }
  const hooksPath = hooksPathOf(root);
  return { prePush: gitHookState(root, 'pre-push'), preCommit: gitHookState(root, 'pre-commit'), claude, agents: agentsState(root), hooksPath };
}

/** Removes a git hook, only if it is tollbar's own file. */
export function uninstallGitHook(cwd: string, name: GitHookName = 'pre-push'): { path: string; removed: boolean; foreign: boolean; manual: boolean } {
  const root = repoRoot(cwd);
  const s = gitHookState(root, name);
  if (s.state !== 'tollbar') return { path: s.path, removed: false, foreign: s.state === 'foreign', manual: s.manual };
  rmSync(s.path);
  return { path: s.path, removed: true, foreign: false, manual: false };
}

/** Writes .git/hooks/pre-push or pre-commit (honours core.hooksPath). Never overwrites a hook that isn't tollbar's. */
export function installGitHook(cwd: string, opts: { ai: boolean; hook?: GitHookName }): { path: string; replaced: boolean } {
  const name = opts.hook ?? 'pre-push';
  const root = repoRoot(cwd);
  const path = gitHookPath(root, name);
  const hooksDir = dirname(path);
  const command = `tollbar hook ${name}${opts.ai ? ' --ai' : ''}`;
  let replaced = false;
  if (existsSync(path)) {
    if (!readFileSync(path, 'utf8').includes(GIT_HOOK_MARKS[name])) throw new Error(foreignHookHelp(root, name, path, opts.ai));
    replaced = true;
  }
  const push = name === 'pre-push';
  const script = [
    '#!/bin/sh',
    `${GIT_HOOK_MARKS[name]} (tollbar hook install ${push ? '--git' : '--pre-commit'}). To skip it once: git ${push ? 'push' : 'commit'} --no-verify`,
    `command -v tollbar >/dev/null 2>&1 || { echo "tollbar not found: ${push ? 'pushing' : 'committing'} without review" >&2; exit 0; }`,
    `exec ${command} "$@"`,
    '',
  ].join('\n');
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(path, script, { encoding: 'utf8', mode: 0o755 });
  return { path, replaced };
}

// ---------------------------------------------------------------------------
// git pre-commit hook: rules only by default, under a second. It stops what must never reach the
// history (a key, a .env file, SQL injection...) before it is in a commit, where removing it means
// rewriting history. Everything else is left to the pre-push hook and the reviews after it.

export async function preCommit(opts: { cwd: string; ai: boolean; gate: Severity }): Promise<{ blocked: boolean; result?: ReviewResult; skipped?: string }> {
  const root = repoRoot(opts.cwd);
  // A merge commit brings in work that was reviewed on its own branch: reviewing it again here would
  // block on other people's code.
  if (verify(root, 'MERGE_HEAD')) return { blocked: false, skipped: 'merge' };
  const result = await review({ cwd: root, staged: true, ai: opts.ai, gate: opts.gate });
  appendHistory(result, 'pre-commit');
  const color = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  if (result.blocked) process.stderr.write(renderText(result, color) + '\n');
  else if (result.findings.length) {
    // The commit goes ahead: a short list, not the full report on every commit.
    const n = result.findings.length;
    const lines = [t(`tollbar: ${n} ${n === 1 ? 'cosa para mirar' : 'cosas para mirar'} en este commit (no lo frena):`, `tollbar: ${n} ${n === 1 ? 'thing' : 'things'} to look at in this commit (it goes ahead):`)];
    result.findings.forEach((f, i) => lines.push(`  ${i + 1}. [${sevLabel(f.severity)}] ${f.title} · ${f.file}:${f.line}`));
    if (result.hiddenCount) lines.push(t(`  (+${result.hiddenCount} detalles menores)`, `  (+${result.hiddenCount} minor issues)`));
    lines.push(dim(t('  Detalle: tollbar review --commit HEAD · falsa alarma: tollbar ignore <n>', '  Details: tollbar review --commit HEAD · false alarm: tollbar ignore <n>')));
    process.stderr.write(lines.join('\n') + '\n');
  } else {
    process.stderr.write(dim(t(`tollbar: nada grave en lo que vas a commitear (${(result.durationMs / 1000).toFixed(1)} s)`, `tollbar: nothing serious in this commit (${(result.durationMs / 1000).toFixed(1)} s)`)) + '\n');
  }
  if (result.blocked) {
    process.stderr.write(
      t(
        '\nCommit frenado por tollbar: esto no tiene que quedar en el historial. Arreglalo y volvé a commitear; si es una falsa alarma: tollbar ignore <n>. Para commitear igual esta vez: git commit --no-verify\n',
        '\nCommit stopped by tollbar: this should never reach the history. Fix it and commit again; if it is a false alarm: tollbar ignore <n>. To commit anyway this once: git commit --no-verify\n',
      ),
    );
  }
  return { blocked: result.blocked, result };
}

// ---------------------------------------------------------------------------
// AGENTS.md block: for coding agents without a hook tollbar can install (Codex, Cursor, Copilot,
// Gemini CLI...). A few lines that ask the agent to run tollbar before it says a task is done. The
// agent follows it like any other instruction in that file; nothing enforces it, unlike the hooks.

export const AGENTS_FILE = 'AGENTS.md';
const AGENTS_BLOCK = /<!-- tollbar:start[^\n]*-->[\s\S]*?<!-- tollbar:end -->/;

/** The block tollbar keeps in AGENTS.md. Always in English: it is written for the agent. */
export function agentsBlock(ai: boolean): string {
  const cmd = `tollbar review --gate major${ai ? '' : ' --no-ai'}`;
  return [
    '<!-- tollbar:start (written by "tollbar hook install --agents"; "tollbar hook uninstall --agents" removes it) -->',
    '## Before you say a task is done: tollbar',
    '',
    'Review your changes and fix anything serious before telling the user you are done:',
    '',
    '```sh',
    cmd,
    '```',
    '',
    `- It reviews uncommitted work (or the last commit, if there is none). If you committed during the task, review all of it: \`${cmd} --since <the commit you started from>\`.`,
    '- Exit code 2 means something serious: fix it and run the review again, at most twice. Then mention anything still flagged.',
    '- If you think a finding is a false alarm, tell the user and let them decide; never run `tollbar ignore` yourself.',
    "- If the `tollbar` command isn't available or fails, say so in your summary; don't install it.",
    '<!-- tollbar:end -->',
  ].join('\n');
}

export interface AgentsState {
  path: string;
  exists: boolean;
  /** tollbar: the file has tollbar's block. */
  state: 'none' | 'tollbar';
  ai: boolean;
  /** git tracks the file: changing it changes the repo. */
  tracked: boolean;
  /** git ignores the file (or it is outside the repo). */
  ignored: boolean;
}

/** `file`: AGENTS.md at the repo root by default; another file (CLAUDE.md, GEMINI.md...) if given. */
export function agentsState(root: string, file?: string): AgentsState {
  const path = file ? resolve(root, file) : join(root, AGENTS_FILE);
  const rel = relative(resolve(root), path).replace(/\\/g, '/');
  const inside = Boolean(rel) && !rel.startsWith('../') && !isAbsolute(rel);
  const tracked = inside && git(root, ['ls-files', '--', rel], true).trim() !== '';
  const ignored = !inside || git(root, ['check-ignore', '--', rel], true).trim() !== '';
  if (!existsSync(path)) return { path, exists: false, state: 'none', ai: false, tracked, ignored };
  const m = AGENTS_BLOCK.exec(readFileSync(path, 'utf8'));
  return { path, exists: true, state: m ? 'tollbar' : 'none', ai: Boolean(m && !/--no-ai\b/.test(m[0])), tracked, ignored };
}

/**
 * Adds tollbar's block to AGENTS.md (or replaces the one already there), creating the file if needed.
 * `local` (work profile): never touches a file git tracks, and makes git ignore a new one through
 * .git/info/exclude, so nothing is added to the repo.
 */
export function installAgents(cwd: string, opts: { ai: boolean; file?: string; local?: boolean }): { path: string; replaced: boolean; created: boolean; excluded: boolean } {
  const root = repoRoot(cwd);
  const s = agentsState(root, opts.file);
  const rel = relative(resolve(root), s.path).replace(/\\/g, '/');
  if (opts.local && s.tracked) {
    throw new Error(
      t(
        `git sigue ${rel}: con --local tollbar no cambia archivos que van con el repo. Sacá --local, o pegá el bloque a mano (tollbar hook install --agents --print).`,
        `git tracks ${rel}: with --local tollbar doesn't change files that go with the repo. Drop --local, or paste the block yourself (tollbar hook install --agents --print).`,
      ),
    );
  }
  const text = s.exists ? readFileSync(s.path, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const block = agentsBlock(opts.ai).replace(/\n/g, eol);
  const next = s.state === 'tollbar' ? text.replace(AGENTS_BLOCK, () => block) : text.trim() ? `${text.replace(/\s+$/, '')}${eol}${eol}${block}${eol}` : `${block}${eol}`;
  mkdirSync(dirname(s.path), { recursive: true });
  writeFileSync(s.path, next, 'utf8');
  let excluded = false;
  if (opts.local && !s.ignored) {
    const exclude = resolve(root, git(root, ['rev-parse', '--git-path', 'info/exclude']).trim());
    const cur = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    mkdirSync(dirname(exclude), { recursive: true });
    writeFileSync(exclude, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}/${rel}\n`, 'utf8');
    excluded = true;
  }
  return { path: s.path, replaced: s.state === 'tollbar', created: !s.exists, excluded };
}

/** Takes tollbar's block out of AGENTS.md; the rest of the file stays. A file left empty is deleted. */
export function uninstallAgents(cwd: string, file?: string): { path: string; removed: boolean; deleted: boolean } {
  const root = repoRoot(cwd);
  const s = agentsState(root, file);
  if (s.state !== 'tollbar') return { path: s.path, removed: false, deleted: false };
  const text = readFileSync(s.path, 'utf8');
  const m = AGENTS_BLOCK.exec(text)!;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const before = text.slice(0, m.index).replace(/\s+$/, '');
  const after = text.slice(m.index + m[0].length).replace(/^\s+/, '');
  const rest = before && after ? `${before}${eol}${eol}${after}` : before || after;
  if (!rest.trim()) {
    rmSync(s.path);
    return { path: s.path, removed: true, deleted: true };
  }
  writeFileSync(s.path, rest.endsWith('\n') ? rest : rest + eol, 'utf8');
  return { path: s.path, removed: true, deleted: false };
}
