import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { git, hasLocalChanges, repoRoot, verify } from './git.ts';
import { appendHistory } from './history.ts';
import { agentPrompt, renderText } from './report.ts';
import { review, type ReviewResult } from './review.ts';
import type { Severity } from './types.ts';
import { t } from './i18n.ts';

/**
 * Claude Code Stop hook: when the agent is about to say "done", review what it left uncommitted.
 * If something major or worse shows up, block the stop and hand the findings back to the agent.
 * Docs: https://code.claude.com/docs/en/hooks (Stop: decision "block" + reason; stop_hook_active).
 */
export interface HookInput {
  cwd?: string;
  stop_hook_active?: boolean;
  hook_event_name?: string;
}

export interface HookDecision {
  block: boolean;
  reason?: string;
  result?: ReviewResult;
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

export async function claudeStop(input: HookInput, opts: { ai: boolean; gate: Severity }): Promise<HookDecision> {
  // Already continuing because of us once: let it stop, never loop.
  if (input.stop_hook_active) return { block: false, skipped: 'stop_hook_active' };
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let roots: string[];
  try {
    const root = repoRoot(cwd);
    roots = hasLocalChanges(root) ? [root] : [];
  } catch {
    // A workspace folder with many repos: review the ones this session touched.
    roots = reposUnder(cwd).filter((r) => hasLocalChanges(r) && changedRecently(r, RECENT_MINUTES));
  }
  if (!roots.length) return { block: false, skipped: 'no hay cambios sin commitear' };

  const blocking: ReviewResult[] = [];
  let last: ReviewResult | undefined;
  for (const root of roots) {
    const result = await review({ cwd: root, uncommitted: true, ai: opts.ai, gate: opts.gate, maxFindings: 10 });
    appendHistory(result, 'hook');
    last = result;
    if (result.blocked) blocking.push(result);
  }
  if (!blocking.length) return { block: false, result: last };

  const many = roots.length > 1;
  const reason = [
    t(`tollbar revisó los cambios sin commitear y encontró problemas que hay que resolver antes de terminar:`, `tollbar reviewed the uncommitted changes and found problems to fix before finishing:`),
    ...blocking.flatMap((r) => ['', ...(many ? [t(`En ${r.root}:`, `In ${r.root}:`)] : []), agentPrompt(r)]),
    '',
    t(
      'Arreglá los que sean reales. Si alguno te parece una falsa alarma, no lo ignores por tu cuenta: explicale al usuario por qué en tu respuesta, y él decide si lo anota con "tollbar ignore".',
      'Fix the real ones. If one looks like a false alarm, do not ignore it on your own: explain why to the user in your reply, and they decide whether to record it with "tollbar ignore".',
    ),
  ].join('\n');
  return { block: true, reason, result: blocking[0] };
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

const isTollbarEntry = (h: any) => typeof h?.command === 'string' && h.command.startsWith(HOOK_MARK);

/** tollbar's Stop hook in one Claude Code settings file, if it is there. */
export function claudeHookIn(path: string): { ai: boolean } | undefined {
  let settings: any;
  try {
    settings = readSettings(path);
  } catch {
    return undefined;
  }
  const stop = settings?.hooks?.Stop;
  for (const group of Array.isArray(stop) ? stop : []) {
    const h = Array.isArray(group?.hooks) ? group.hooks.find(isTollbarEntry) : undefined;
    if (h) return { ai: /\s--ai\b/.test(h.command) };
  }
  return undefined;
}

/** Adds (or updates) the Stop hook in .claude/settings.json (or settings.local.json). */
export function installHook(cwd: string, opts: { ai: boolean; local: boolean }): { path: string; command: string; replaced: boolean } {
  const path = claudeSettingsPath(cwd, opts.local);
  const settings: any = readSettings(path);
  const command = `${HOOK_MARK}${opts.ai ? ' --ai' : ''}`;
  const entry = { type: 'command', command, timeout: opts.ai ? 300 : 60 };
  settings.hooks ??= {};
  settings.hooks.Stop ??= [];
  let replaced = false;
  for (const group of settings.hooks.Stop) {
    for (const [i, h] of (group.hooks ?? []).entries()) {
      if (typeof h.command === 'string' && h.command.startsWith(HOOK_MARK)) {
        group.hooks[i] = entry;
        replaced = true;
      }
    }
  }
  if (!replaced) settings.hooks.Stop.push({ hooks: [entry] });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { path, command, replaced };
}

/**
 * Takes tollbar's Stop hook out of .claude/settings.json (or settings.local.json). Every other hook
 * and setting stays as it was; a file left empty (tollbar created it) is deleted.
 */
export function uninstallHook(cwd: string, opts: { local: boolean }): { path: string; removed: number; deleted: boolean } {
  const path = claudeSettingsPath(cwd, opts.local);
  if (!existsSync(path)) return { path, removed: 0, deleted: false };
  const settings: any = readSettings(path);
  const stop = settings?.hooks?.Stop;
  if (!Array.isArray(stop)) return { path, removed: 0, deleted: false };
  let removed = 0;
  const groups = stop
    .map((group: any) => {
      if (!Array.isArray(group?.hooks)) return group;
      const kept = group.hooks.filter((h: any) => !isTollbarEntry(h));
      removed += group.hooks.length - kept.length;
      return kept.length === group.hooks.length ? group : { ...group, hooks: kept };
    })
    .filter((group: any) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
  if (!removed) return { path, removed: 0, deleted: false };
  if (groups.length) settings.hooks.Stop = groups;
  else delete settings.hooks.Stop;
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  if (!Object.keys(settings).length) {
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

export async function prePush(
  stdin: string,
  opts: { cwd: string; ai: boolean; gate: Severity; remote?: string },
): Promise<{ blocked: boolean; results: ReviewResult[] }> {
  const root = repoRoot(opts.cwd);
  // Branch pushes only (tags and deletions carry no new code to review).
  const refs = parsePushRefs(stdin).filter((r) => r.remoteRef.startsWith('refs/heads/') && !ZERO_SHA.test(r.localSha));
  const results: ReviewResult[] = [];
  const color = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
  for (const ref of refs) {
    const branch = ref.remoteRef.replace(/^refs\/heads\//, '');
    const base = pushBase(root, ref, opts.remote);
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

/** The pre-push hook file git runs for this repo (honours core.hooksPath). */
export function gitHookPath(root: string): string {
  return join(resolve(root, git(root, ['rev-parse', '--git-path', 'hooks']).trim()), 'pre-push');
}

export interface PrePushState {
  path: string;
  /** none: no hook · tollbar: ours · foreign: someone else's (maybe calling tollbar from a line they added). */
  state: 'none' | 'tollbar' | 'foreign';
  ai: boolean;
  /** A foreign hook that runs `tollbar hook pre-push` from a line someone added by hand. */
  manual: boolean;
}

export function prePushState(root: string): PrePushState {
  const path = gitHookPath(root);
  if (!existsSync(path)) return { path, state: 'none', ai: false, manual: false };
  const text = readFileSync(path, 'utf8');
  const call = /tollbar hook pre-push([^\n]*)/.exec(text);
  const ai = Boolean(call && /\s--ai\b/.test(call[1]));
  if (text.includes(GIT_HOOK_MARK)) return { path, state: 'tollbar', ai, manual: false };
  return { path, state: 'foreign', ai, manual: Boolean(call) };
}

/** What tollbar has installed in this repo: the pre-push hook and the Claude Code Stop hook (and where). */
export interface HookState {
  prePush: PrePushState;
  claude: Array<{ path: string; local: boolean; ai: boolean }>;
  /** core.hooksPath, when the repo sends its hooks somewhere other than .git/hooks. */
  hooksPath?: string;
}

export function hookState(root: string): HookState {
  const claude: HookState['claude'] = [];
  for (const local of [false, true]) {
    const path = join(root, '.claude', local ? 'settings.local.json' : 'settings.json');
    const h = claudeHookIn(path);
    if (h) claude.push({ path, local, ai: h.ai });
  }
  const hooksPath = git(root, ['config', '--get', 'core.hooksPath'], true).trim() || undefined;
  return { prePush: prePushState(root), claude, hooksPath };
}

/** Removes the pre-push hook, only if it is tollbar's own file. */
export function uninstallGitHook(cwd: string): { path: string; removed: boolean; foreign: boolean; manual: boolean } {
  const root = repoRoot(cwd);
  const s = prePushState(root);
  if (s.state !== 'tollbar') return { path: s.path, removed: false, foreign: s.state === 'foreign', manual: s.manual };
  rmSync(s.path);
  return { path: s.path, removed: true, foreign: false, manual: false };
}

/** Writes .git/hooks/pre-push (honours core.hooksPath). Never overwrites a hook that isn't tollbar's. */
export function installGitHook(cwd: string, opts: { ai: boolean }): { path: string; replaced: boolean } {
  const root = repoRoot(cwd);
  const path = gitHookPath(root);
  const hooksDir = dirname(path);
  const command = `tollbar hook pre-push${opts.ai ? ' --ai' : ''}`;
  let replaced = false;
  if (existsSync(path)) {
    if (!readFileSync(path, 'utf8').includes(GIT_HOOK_MARK)) {
      throw new Error(
        t(
          `Ya hay un hook pre-push en ${path} que no es de tollbar; no lo piso. Para sumar tollbar, agregale esta línea:\n  ${command} || exit 1`,
          `There is already a pre-push hook in ${path} that isn't tollbar's; leaving it alone. To add tollbar, append this line:\n  ${command} || exit 1`,
        ),
      );
    }
    replaced = true;
  }
  const script = [
    '#!/bin/sh',
    `${GIT_HOOK_MARK} (tollbar hook install --git). To skip it once: git push --no-verify`,
    'command -v tollbar >/dev/null 2>&1 || { echo "tollbar not found: pushing without review" >&2; exit 0; }',
    `exec ${command} "$@"`,
    '',
  ].join('\n');
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(path, script, { encoding: 'utf8', mode: 0o755 });
  return { path, replaced };
}
