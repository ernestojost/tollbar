import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { linesFromEnd } from './request.ts';

/**
 * Which changed files are this agent session's own work, read from the Claude Code transcript.
 *
 * A file is the session's when:
 *   - the agent wrote it with Edit / Write / MultiEdit / NotebookEdit (and the tool didn't fail), or
 *   - it changed while one of the session's commands was running (Bash, PowerShell, an MCP tool):
 *     its mtime or ctime falls between that tool call and its result, give or take 2 seconds, or
 *   - an earlier Stop of the same session already found it was.
 *
 * Another session working in the same folder, or the person editing by hand, is left alone. Only file
 * paths, offsets and times are kept between stops: never commands or conversation text.
 */

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const isCommandTool = (name: string) => name === 'Bash' || name === 'PowerShell' || name.startsWith('mcp__');
export const SLACK_MS = 2000;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_MS = 1500;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const MAX_SUBAGENTS = 50;

/** While a command ran (ms). roots: the repos it worked in or named (only when looking at a folder of repos). */
export interface ToolWindow {
  from: number;
  to: number;
  roots?: string[];
}

/** Where the last reading stopped, so the next Stop only reads what was added. */
export interface ScanState {
  path: string;
  offset: number;
  /** Subagent transcripts (by file name) and how far each was read. */
  subs: Record<string, number>;
  /** The first reading couldn't go back to the start: nothing is known about changes before this time (ms). */
  horizon?: number;
}

export interface Scan {
  /** The transcript looks like a Claude Code one. false: attribution isn't possible, use the old rules. */
  ok: boolean;
  /** pathKey of every file written with an edit tool in what was read. */
  explicit: Set<string>;
  windows: ToolWindow[];
  horizon?: number;
  next: ScanState;
}

/**
 * One spelling per path, to compare paths from git, from the transcript and from the file system:
 * forward slashes, Git Bash's /c/ as c:/, no trailing slash, lower case where names ignore case.
 */
export function pathKey(p: string, base?: string, platform: NodeJS.Platform = process.platform): string {
  const win = platform === 'win32';
  let s = p.replace(/\\/g, '/');
  if (win) s = s.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
  const absolute = win ? /^[a-zA-Z]:(\/|$)/.test(s) || s.startsWith('//') : s.startsWith('/');
  if (!absolute && base) s = `${pathKey(base, undefined, platform)}/${s}`;
  s = posix.normalize(s);
  if (s.length > 1 && s.endsWith('/') && !/^[a-zA-Z]:\/$/.test(s)) s = s.slice(0, -1);
  return win || platform === 'darwin' ? s.toLowerCase() : s;
}

const inside = (key: string, root: string) => key === root || key.startsWith(`${root}/`);

function emptyScan(path: string): Scan {
  return { ok: false, explicit: new Set(), windows: [], next: { path, offset: 0, subs: {} } };
}

/** Complete lines from `from` to the end of the file, and where the last complete one ends. */
function readForward(path: string, from: number, size: number): { lines: string[]; end: number } {
  const lines: string[] = [];
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return { lines, end: from };
  }
  let pos = from;
  let end = from;
  let rest = Buffer.alloc(0);
  let skipping = false;
  try {
    while (pos < size) {
      const n = Math.min(CHUNK, size - pos);
      const chunk = Buffer.alloc(n);
      readSync(fd, chunk, 0, n, pos);
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const bufStart = pos - rest.length;
      pos += n;
      let start = 0;
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] !== 0x0a) continue;
        if (!skipping && i > start) lines.push(buf.subarray(start, i).toString('utf8'));
        skipping = false;
        start = i + 1;
        end = bufStart + i + 1;
      }
      rest = buf.subarray(start);
      if (rest.length > MAX_LINE_BYTES) {
        rest = Buffer.alloc(0); // one huge line (a pasted file): skip it up to its end
        skipping = true;
      }
    }
  } catch {
    // a read error halfway: what was read so far still counts
  } finally {
    closeSync(fd);
  }
  return { lines, end };
}

type Event = { kind: 'use'; id: string; name: string; at: number; cwd?: string; path?: string; command?: string } | { kind: 'result'; id: string; at: number; error: boolean };

const MAYBE_CC = (line: string) => line.includes('"type":"assistant"') || line.includes('"type":"user"');
const MAYBE_TOOL = (line: string) => line.includes('"tool_use"') || line.includes('"tool_result"');

/** The tool calls and results on one transcript line (oldest first). Lines without a time don't count. */
function eventsOf(j: any): Event[] {
  if (j?.type !== 'assistant' && j?.type !== 'user') return [];
  const at = Date.parse(j.timestamp);
  const content = j.message?.content;
  if (!Number.isFinite(at) || !Array.isArray(content)) return [];
  const cwd = typeof j.cwd === 'string' ? j.cwd : undefined;
  const out: Event[] = [];
  for (const b of content) {
    if (j.type === 'assistant' && b?.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
      const i = b.input ?? {};
      const path = [i.file_path, i.notebook_path].find((x) => typeof x === 'string' && x);
      out.push({ kind: 'use', id: b.id, name: b.name, at, cwd, path, command: typeof i.command === 'string' ? i.command : undefined });
    } else if (j.type === 'user' && b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
      out.push({ kind: 'result', id: b.tool_use_id, at, error: b.is_error === true });
    }
  }
  return out;
}

/** The repos a command worked in (its line's cwd) or names (an absolute path, or a path relative to that cwd). */
function rootsOf(command: string | undefined, cwd: string | undefined, repos: string[], platform: NodeJS.Platform): string[] {
  const cwdKey = cwd ? pathKey(cwd, undefined, platform) : undefined;
  const fold = platform === 'win32' || platform === 'darwin';
  let text = (command ?? '').replace(/\\/g, '/');
  if (platform === 'win32') text = text.replace(/(^|[\s"'=:(])\/([a-zA-Z])\//g, '$1$2:/');
  if (fold) text = text.toLowerCase();
  const out: string[] = [];
  for (const root of repos) {
    if (cwdKey && inside(cwdKey, root)) {
      out.push(root);
      continue;
    }
    if (!text) continue;
    if (text.includes(root)) {
      out.push(root);
      continue;
    }
    if (cwdKey && root.startsWith(`${cwdKey}/`)) {
      const rel = root.slice(cwdKey.length + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^\\w.-])${rel}(?=$|[^\\w.-])`).test(text)) out.push(root);
    }
  }
  return out;
}

/** Turns one file's events (oldest first) into explicit writes and command windows. */
function collect(events: Event[], scan: Scan, now: number, repos: string[] | undefined, platform: NodeJS.Platform): void {
  const pending = new Map<string, Extract<Event, { kind: 'use' }>>();
  const windowOf = (u: Extract<Event, { kind: 'use' }>, to: number): ToolWindow => ({
    from: u.at,
    to,
    ...(repos ? { roots: rootsOf(u.command, u.cwd, repos, platform) } : {}),
  });
  for (const e of events) {
    if (e.kind === 'use') {
      if (WRITE_TOOLS.has(e.name) ? e.path : isCommandTool(e.name)) pending.set(e.id, e);
      continue;
    }
    const u = pending.get(e.id);
    if (!u) continue;
    pending.delete(e.id);
    if (WRITE_TOOLS.has(u.name)) {
      if (!e.error) scan.explicit.add(pathKey(u.path!, u.cwd, platform));
    } else {
      scan.windows.push(windowOf(u, e.at));
    }
  }
  // A command still running when the agent stopped (a background subagent's): it counts up to now.
  for (const u of pending.values()) if (!WRITE_TOOLS.has(u.name)) scan.windows.push(windowOf(u, now));
}

function parse(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export interface ScanOptions {
  /** Repo roots (any spelling) when the session's folder holds many repos: windows then say which repos they touched. */
  repos?: string[];
  maxBytes?: number;
  maxMs?: number;
  now?: number;
  platform?: NodeJS.Platform;
}

/**
 * Reads the session transcript (and its subagents' transcripts) for what the agent wrote and when its
 * commands ran. The first time it reads backwards from the end, up to 32 MB / 1.5 s; after that only
 * what was added since the last Stop. Never throws: an unreadable or unknown file gives ok: false.
 */
export function scanTranscript(path: string, prev: ScanState | undefined, opts: ScanOptions = {}): Scan {
  const platform = opts.platform ?? process.platform;
  const maxBytes = opts.maxBytes ?? MAX_BYTES;
  const deadline = Date.now() + (opts.maxMs ?? MAX_MS);
  const now = opts.now ?? Date.now();
  const repos = opts.repos?.map((r) => pathKey(r, undefined, platform));
  const scan = emptyScan(path);
  try {
    const size = statSync(path).size;
    const incremental = prev && prev.path === path && prev.offset <= size && size - prev.offset <= maxBytes;
    let events: Event[] = [];
    if (incremental) {
      const { lines, end } = readForward(path, prev.offset, size);
      for (const line of lines) if (MAYBE_TOOL(line) && MAYBE_CC(line)) events.push(...eventsOf(parse(line)));
      scan.ok = true; // the format was recognized when this state was saved
      scan.horizon = prev.horizon;
      scan.next = { path, offset: end, subs: { ...prev.subs }, ...(prev.horizon ? { horizon: prev.horizon } : {}) };
    } else {
      const backwards: Event[][] = [];
      let oldest: number | undefined;
      const gen = linesFromEnd(path, maxBytes, deadline);
      let step = gen.next();
      while (!step.done) {
        const line = step.value;
        if (MAYBE_CC(line) && (!scan.ok || MAYBE_TOOL(line))) {
          const j = parse(line);
          const at = Date.parse(j?.timestamp);
          if ((j?.type === 'assistant' || j?.type === 'user') && Number.isFinite(at) && j.message && typeof j.message === 'object') {
            scan.ok = true;
            oldest = at;
            backwards.push(eventsOf(j));
          }
        }
        step = gen.next();
      }
      if (!scan.ok) return scan;
      const reachedStart = step.value === true;
      events = backwards.reverse().flat();
      if (!reachedStart) scan.horizon = oldest ?? now;
      scan.next = { path, offset: size, subs: {}, ...(scan.horizon ? { horizon: scan.horizon } : {}) };
    }
    collect(events, scan, now, repos, platform);
    readSubagents(path, prev && prev.path === path ? prev.subs : {}, scan, { maxBytes, deadline, now, repos, platform });
  } catch {
    return emptyScan(path);
  }
  return scan;
}

/** Subagents write their own transcripts next to the session's: <transcript>/subagents/agent-*.jsonl. */
function readSubagents(path: string, prevSubs: Record<string, number>, scan: Scan, o: { maxBytes: number; deadline: number; now: number; repos?: string[]; platform: NodeJS.Platform }): void {
  const dir = join(dirname(path), basename(path).replace(/\.jsonl$/i, ''), 'subagents');
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^agent-.*\.jsonl$/i.test(n));
  } catch {
    return; // no subagents in this session
  }
  const files = names
    .map((n) => {
      try {
        const s = statSync(join(dir, n));
        return { n, size: s.size, mtime: s.mtimeMs };
      } catch {
        return undefined;
      }
    })
    .filter((f): f is { n: string; size: number; mtime: number } => Boolean(f))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_SUBAGENTS);
  for (const f of files) {
    let from = prevSubs[f.n] ?? 0;
    if (f.size <= from) continue;
    if (Date.now() > o.deadline) break; // the rest is read at the next Stop: its offset didn't move
    if (f.size - from > o.maxBytes) from = f.size - o.maxBytes; // the first line read is a fragment: it won't parse
    const { lines, end } = readForward(join(dir, f.n), from, f.size);
    const events: Event[] = [];
    for (const line of lines) if (MAYBE_TOOL(line) && MAYBE_CC(line)) events.push(...eventsOf(parse(line)));
    collect(events, scan, o.now, o.repos, o.platform);
    scan.next.subs[f.n] = end;
  }
}

/** Repos with evidence of this session: a file written or attributed inside, or a command that ran in or named it. */
export function candidateRoots(repos: string[], scan: Scan, touched: Set<string>, platform: NodeJS.Platform = process.platform): string[] {
  const written = [...scan.explicit, ...touched];
  return repos.filter((repo) => {
    const key = pathKey(repo, undefined, platform);
    return written.some((p) => inside(p, key)) || scan.windows.some((w) => w.roots?.includes(key));
  });
}

function timesOf(abs: string, rootKey: string, platform: NodeJS.Platform): number[] | undefined {
  try {
    const s = statSync(abs);
    return [s.mtimeMs, s.ctimeMs];
  } catch {
    // deleted: the folder it was in changed when it went away
  }
  let d = dirname(abs);
  while (inside(pathKey(d, undefined, platform), rootKey)) {
    try {
      const s = statSync(d);
      return [s.mtimeMs, s.ctimeMs];
    } catch {
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  return undefined;
}

/**
 * Whether one changed file is this session's work. 'unknown': it changed before the oldest part of
 * the transcript that could be read, so nothing can be said (one repo: reviewed as before; a folder
 * of repos: left out).
 */
export function fileIsMine(
  abs: string,
  scan: Scan,
  touched: Set<string>,
  ctx: { rootKey: string; mode: 'single' | 'workspace'; platform?: NodeJS.Platform },
): 'mine' | 'other' | 'unknown' {
  const platform = ctx.platform ?? process.platform;
  const key = pathKey(abs, undefined, platform);
  if (touched.has(key) || scan.explicit.has(key)) return 'mine';
  const times = timesOf(abs, ctx.rootKey, platform);
  if (!times) return 'other';
  const windows = ctx.mode === 'single' ? scan.windows : scan.windows.filter((w) => w.roots?.includes(ctx.rootKey));
  if (windows.some((w) => times.some((t) => t >= w.from - SLACK_MS && t <= w.to + SLACK_MS))) return 'mine';
  if (scan.horizon && Math.max(...times) < scan.horizon) return 'unknown';
  return 'other';
}
