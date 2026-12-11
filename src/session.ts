import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { git, repoRoot, verify } from './git.ts';
import { pathKey, type ScanState } from './attribution.ts';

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
  /**
   * Per repo root (keyed by pathKey, so c:\x, C:/x and /c/x are one repo): the commit the last Stop
   * review covered up to, and when (ms); and the change last compared with the request.
   */
  repos: Record<string, { reviewedHead: string; at?: number; requestHash?: string }>;
  /** Findings already handed back to the agent in this session: they don't block again. */
  handedBack: string[];
  /** The newest message the last completed request check covered (ms). Later messages are "current". No text is kept. */
  requestAt?: number;
  /** How far the transcript was read for attribution (paths and offsets only). */
  scan?: ScanState;
  /** Files found to be this session's work (pathKey), newest last. */
  touched?: string[];
  /** The last stop that was reviewed: a second hook for the same stop is skipped. */
  lastStop?: { at: number; key: string };
  /** Stops in a row that sent the agent back: a brake for agents that don't say it's a second round. */
  blocks?: number;
}

const MAX_TOUCHED = 5000;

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
      repos: rekey(data.repos && typeof data.repos === 'object' ? data.repos : {}),
      handedBack: Array.isArray(data.handedBack) ? data.handedBack.filter((x: unknown) => typeof x === 'string') : [],
      requestAt: typeof data.requestAt === 'number' ? data.requestAt : undefined,
      scan: validScan(data.scan),
      touched: Array.isArray(data.touched) ? data.touched.filter((x: unknown) => typeof x === 'string') : undefined,
      lastStop: data.lastStop && typeof data.lastStop.at === 'number' && typeof data.lastStop.key === 'string' ? data.lastStop : undefined,
      blocks: typeof data.blocks === 'number' ? data.blocks : undefined,
    };
  } catch {
    return { repos: {}, handedBack: [] };
  }
}

/** One entry per repo: older files spelled the same repo two ways (from git, and from the folder walk). */
function rekey(repos: Record<string, any>): SessionState['repos'] {
  const out: SessionState['repos'] = {};
  for (const [root, entry] of Object.entries(repos)) {
    if (!entry || typeof entry.reviewedHead !== 'string') continue;
    const key = pathKey(root);
    if (!out[key] || (entry.at ?? 0) > (out[key].at ?? 0)) out[key] = entry;
  }
  return out;
}

function validScan(v: any): ScanState | undefined {
  if (!v || typeof v.path !== 'string' || typeof v.offset !== 'number') return undefined;
  const subs: Record<string, number> = {};
  for (const [k, n] of Object.entries(v.subs ?? {})) if (typeof n === 'number') subs[k] = n;
  return { path: v.path, offset: v.offset, subs, ...(typeof v.horizon === 'number' ? { horizon: v.horizon } : {}) };
}

/** The session's entry for a repo, whatever spelling the root comes in. */
export function repoEntry(state: SessionState, root: string): SessionState['repos'][string] | undefined {
  return state.repos[pathKey(root)];
}

export function setRepoEntry(state: SessionState, root: string, entry: SessionState['repos'][string]): void {
  state.repos[pathKey(root)] = entry;
}

export function saveSession(id: string | undefined, state: SessionState): void {
  const path = id ? sessionPath(id) : undefined;
  if (!path) return;
  const data = JSON.stringify({ ...state, handedBack: state.handedBack.slice(-200), ...(state.touched ? { touched: state.touched.slice(-MAX_TOUCHED) } : {}) });
  try {
    mkdirSync(sessionsDir(), { recursive: true });
    // Written whole and then moved into place: a hook running at the same moment never reads half a file.
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, data, 'utf8');
    try {
      renameSync(tmp, path);
    } catch {
      writeFileSync(path, data, 'utf8'); // the target was busy (Windows): plain write, as before
      rmSync(tmp, { force: true });
    }
  } catch {
    // no memory only means the hook behaves as it did before (uncommitted changes only)
  }
}

const LOCK_STALE_MS = 330_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * One Stop review per session at a time. Two hooks for the same stop (the plugin and an entry in
 * settings, or the same command in two config files) start together: the second one gets undefined
 * and leaves quietly. A lock left by a process that died, or older than the hook timeout, is taken
 * over. If the disk can't hold a lock at all, the review runs anyway (never lose a review to a lock).
 */
export function acquireStopLock(id: string): { release(): void } | undefined {
  const free = { release() {} };
  const path = sessionPath(id)?.replace(/\.json$/, '.lock');
  if (!path) return free;
  try {
    mkdirSync(sessionsDir(), { recursive: true });
  } catch {
    return free;
  }
  const mine = `${process.pid} ${Date.now()}`;
  const take = (): boolean => {
    try {
      const fd = openSync(path, 'wx');
      try {
        writeSync(fd, mine);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  };
  const release = () => {
    try {
      if (readFileSync(path, 'utf8') === mine) rmSync(path, { force: true });
    } catch {
      // already gone, or taken over after a timeout: nothing to undo
    }
  };
  try {
    if (take()) return { release };
    let holder = '';
    try {
      holder = readFileSync(path, 'utf8');
    } catch {
      // released between our two calls: try once more below
    }
    const [pid, at] = holder.split(' ').map(Number);
    const stale = !holder || !Number.isFinite(at) || Date.now() - at > LOCK_STALE_MS || !Number.isFinite(pid) || !alive(pid);
    if (!stale) return undefined;
    rmSync(path, { force: true });
    return take() ? { release } : undefined;
  } catch {
    return free;
  }
}

/**
 * SessionStart hook: note when the session began and, in a repo, the commit it starts from (kept on
 * resume and after a compaction). Prints nothing.
 */
export function sessionStart(input: { session_id?: string; conversation_id?: string; cwd?: string; workspace_roots?: string[] }): void {
  const id = input.session_id || input.conversation_id;
  const path = id ? sessionPath(id) : undefined;
  if (!path || existsSync(path)) return;
  const cwd = input.cwd || (Array.isArray(input.workspace_roots) ? input.workspace_roots[0] : undefined) || process.env.CURSOR_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR;
  // git logs HEAD moves in whole seconds: start at the beginning of this second so a commit made in it still counts.
  const startedAt = Math.floor(Date.now() / 1000) * 1000;
  const repos: SessionState['repos'] = {};
  try {
    const root = repoRoot(cwd || process.cwd());
    const head = verify(root, 'HEAD');
    if (head) repos[pathKey(root)] = { reviewedHead: head, at: startedAt };
  } catch {
    // a folder with many repos: each one's start is read from git's log of HEAD moves when needed
  }
  saveSession(id, { startedAt, repos, handedBack: [] });
  pruneSessions();
}

function pruneSessions(): void {
  const dir = sessionsDir();
  try {
    const now = Date.now();
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (/\.(json|lock|tmp)$/.test(n) && now - statSync(p).mtimeMs > (n.endsWith('.json') ? MAX_AGE_MS : LOCK_STALE_MS * 4)) rmSync(p, { force: true });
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
  const entry = repoEntry(state, root);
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
