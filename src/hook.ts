import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, hasLocalChanges, repoRoot } from './git.ts';
import { appendHistory } from './history.ts';
import { agentPrompt } from './report.ts';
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

/** Adds (or updates) the Stop hook in .claude/settings.json (or settings.local.json). */
export function installHook(cwd: string, opts: { ai: boolean; local: boolean }): { path: string; command: string; replaced: boolean } {
  let root = cwd;
  try {
    root = repoRoot(cwd);
  } catch {
    // a workspace folder with several repos inside: install there
  }
  const path = join(root, '.claude', opts.local ? 'settings.local.json' : 'settings.json');
  let settings: any = {};
  if (existsSync(path)) {
    try {
      settings = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new Error(t(`${path} no es JSON válido; no lo toco.`, `${path} is not valid JSON; leaving it alone.`));
    }
  }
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
