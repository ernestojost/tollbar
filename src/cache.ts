import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { git } from './git.ts';
import type { Finding } from './types.ts';

/**
 * Per-file memory of AI reviews, so the same change is never paid for twice: the Claude Code hook
 * reviews it, then the pre-push and the deploy gate reuse that answer and only send what changed.
 *
 * The key is everything the AI saw for that file (its block in the prompt, the system prompt, the
 * project rules and learnings, the model, whether findings get verified). Any change there is a miss.
 * Lives in the repo's .git folder, so it is never committed and each clone has its own.
 */

const VERSION = '1';
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;

/** <git common dir>/tollbar/cache, or undefined outside a repo. */
export function cacheDir(root: string): string | undefined {
  const common = git(root, ['rev-parse', '--git-common-dir'], true).trim();
  return common ? join(resolve(root, common), 'tollbar', 'cache') : undefined;
}

let cached: { path: string; value: string } | undefined;

/**
 * A random value kept in ~/.tollbar, mixed into every key. A repo folder handed over with its .git
 * (a zip, a copied disk) could carry made-up "already reviewed, all fine" entries; keys made on another
 * machine never match this one's, so those are simply ignored.
 */
function machineSecret(): string {
  const path = process.env.TOLLBAR_CACHE_SECRET_FILE || join(homedir(), '.tollbar', 'cache-secret');
  if (cached?.path === path) return cached.value;
  let secret: string;
  try {
    secret = readFileSync(path, 'utf8').trim();
  } catch {
    secret = '';
  }
  if (secret.length < 32) {
    secret = randomBytes(32).toString('hex');
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, secret, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // can't keep it: this run still works, the next one just won't reuse these answers
    }
  }
  cached = { path, value: secret };
  return secret;
}

export function cacheKey(parts: Array<string | number | boolean | undefined>): string {
  const h = createHmac('sha256', machineSecret());
  h.update(VERSION);
  for (const p of parts) h.update(`\u0000${p ?? ''}`);
  return h.digest('hex').slice(0, 40);
}

/** The findings stored for this key, or undefined (missing, expired or unreadable). */
export function cacheGet(dir: string, key: string): Finding[] | undefined {
  const path = join(dir, `${key}.json`);
  try {
    if (Date.now() - statSync(path).mtimeMs > MAX_AGE_MS) return undefined;
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(data?.findings) ? (data.findings as Finding[]) : undefined;
  } catch {
    return undefined;
  }
}

export function cachePut(dir: string, key: string, findings: Finding[]): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${key}.json`), JSON.stringify({ findings }), 'utf8');
  } catch {
    // a read-only .git or a full disk only costs a repeated review next time
  }
}

/** Drops entries older than 14 days, and the oldest ones past 500. */
export function cachePrune(dir: string): void {
  if (!existsSync(dir)) return;
  try {
    const entries = readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => {
        const path = join(dir, n);
        try {
          return { path, mtime: statSync(path).mtimeMs };
        } catch {
          return { path, mtime: 0 };
        }
      })
      .sort((a, b) => b.mtime - a.mtime);
    const now = Date.now();
    entries.forEach((e, i) => {
      if (i >= MAX_ENTRIES || now - e.mtime > MAX_AGE_MS) rmSync(e.path, { force: true });
    });
  } catch {
    // pruning is housekeeping: whatever is left gets another chance on the next review
  }
}
