import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { git, repoRoot, verify } from './git.ts';

/**
 * What tollbar remembers about one Claude Code session, so the Stop hook can see work the agent
 * already committed (not only what it left uncommitted) and never blocks twice on the same problem.
 *
 * Written by the SessionStart hook (start time) and by each Stop review (the HEAD it reviewed up to,
 * and the findings it already handed back). Kept in ~/.tollbar/sessions, one small file per session.
 */
export interface SessionState {
  /** When the session began (ms). Missing when the SessionStart hook wasn't installed. */
  startedAt?: number;
  /** Per repo root: the commit the last Stop review covered up to, and when (ms); and the change last compared with the request. */
  repos: Record<string, { reviewedHead: string; at?: number; requestHash?: string }>;
  /** Findings already handed back to the agent in this session: they don't block again. */
  handedBack: string[];
  /** The newest message the last completed request check covered (ms). Later messages are "current". No text is kept. */
  requestAt?: number;
}

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** More commits than this since the session began is not one session's work (a pull, a branch switch): fall back. */
export const MAX_SESSION_COMMITS = 50;
const ZERO = /^0+$/;

export function sessionsDir(): string {
  return process.env.TOLLBAR_SESSIONS_DIR || join(homedir(), '.tollbar', 'sessions');
}

function sessionPath(id: string): string | undefined {
  return /^[\w-]{1,128}$/.test(id) ? join(sessionsDir(), `${id}.json`) : undefined;
}

export function loadSession(id: string | undefined): SessionState | undefined {
  const path = id ? sessionPath(id) : undefined;
  if (!path) return undefined;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return {
      startedAt: typeof data.startedAt === 'number' ? data.startedAt : undefined,
      repos: data.repos && typeof data.repos === 'object' ? data.repos : {},
      handedBack: Array.isArray(data.handedBack) ? data.handedBack.filter((x: unknown) => typeof x === 'string') : [],
      requestAt: typeof data.requestAt === 'number' ? data.requestAt : undefined,
    };
  } catch {
    return { repos: {}, handedBack: [] };
  }
}

export function saveSession(id: string | undefined, state: SessionState): void {
  const path = id ? sessionPath(id) : undefined;
  if (!path) return;
  try {
    mkdirSync(sessionsDir(), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...state, handedBack: state.handedBack.slice(-200) }), 'utf8');
  } catch {
    // no memory only means the hook behaves as it did before (uncommitted changes only)
  }
}

/**
 * SessionStart hook: note when the session began and, in a repo, the commit it starts from (kept on
 * resume and after a compaction). Prints nothing.
 */
export function sessionStart(input: { session_id?: string; cwd?: string }): void {
  const path = input.session_id ? sessionPath(input.session_id) : undefined;
  if (!path || existsSync(path)) return;
  // git logs HEAD moves in whole seconds: start at the beginning of this second so a commit made in it still counts.
  const startedAt = Math.floor(Date.now() / 1000) * 1000;
  const repos: SessionState['repos'] = {};
  try {
    const root = repoRoot(input.cwd || process.cwd());
    const head = verify(root, 'HEAD');
    if (head) repos[root] = { reviewedHead: head, at: startedAt };
  } catch {
    // a folder with many repos: each one's start is read from git's log of HEAD moves when needed
  }
  saveSession(input.session_id, { startedAt, repos, handedBack: [] });
  pruneSessions();
}

function pruneSessions(): void {
  const dir = sessionsDir();
  try {
    const now = Date.now();
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (n.endsWith('.json') && now - statSync(p).mtimeMs > MAX_AGE_MS) rmSync(p, { force: true });
    }
  } catch {
    // pruning is housekeeping: a file that can't be read or deleted now is tried again next session
  }
}

function reflogPath(root: string): string {
  const dotGit = join(root, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return join(dotGit, 'logs', 'HEAD');
  } catch {
    // no .git folder here (a worktree or a submodule has a .git file): ask git below
  }
  return resolve(root, git(root, ['rev-parse', '--git-path', 'logs/HEAD'], true).trim() || join('.git', 'logs', 'HEAD'));
}

/**
 * The commit HEAD pointed at when the session began, read from git's own log of HEAD moves.
 * undefined when HEAD hasn't moved since (the cheap, common case: one file stat, no git call).
 */
export function headAt(root: string, since: number): string | undefined {
  const path = reflogPath(root);
  try {
    if (statSync(path).mtimeMs < since) return undefined;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      // <old sha> <new sha> <name> <email> <unix time> <tz>\t<message>
      const m = /^([0-9a-f]{40,64}) [0-9a-f]{40,64} .*> (\d+) [+-]\d{4}\t/.exec(line);
      if (m && Number(m[2]) * 1000 >= since) return ZERO.test(m[1]) ? undefined : m[1];
    }
  } catch {
    // no log of HEAD moves (reflogs turned off, a fresh clone): only uncommitted work is reviewed
  }
  return undefined;
}

/**
 * Where this session's work in the repo starts, when the agent committed some of it: the commit the
 * last Stop review covered, or HEAD at the session start. undefined when nothing was committed since.
 */
export function sessionBase(root: string, state: SessionState): { base: string; commits: number } | undefined {
  const entry = state.repos[root];
  const prior = entry?.reviewedHead ?? (state.startedAt ? headAt(root, state.startedAt) : undefined);
  if (!prior) return undefined;
  const head = verify(root, 'HEAD');
  if (!head || head === prior || !verify(root, prior)) return undefined;
  const base = git(root, ['merge-base', prior, head], true).trim();
  if (!base) return undefined;
  const range = `${base}..${head}`;
  const commits = Number(git(root, ['rev-list', '--count', range], true).trim()) || 0;
  if (!commits || commits > MAX_SESSION_COMMITS) return undefined;
  // Commits made before that point (a switch to an older branch, a pull) aren't the agent's work:
  // then only what is uncommitted gets reviewed, as before.
  const from = entry?.at ?? state.startedAt;
  if (from) {
    const older = Number(git(root, ['rev-list', '--count', `--before=@${Math.floor(from / 1000) - 1}`, range], true).trim()) || 0;
    if (older) return undefined;
  }
  return { base, commits };
}
