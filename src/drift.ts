import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DEPLOY_REF, git, repoRoot } from './git.ts';
import { matchesAny } from './diff.ts';

export interface DriftOptions {
  cwd: string;
  /** user@host */
  ssh: string;
  /** Directory on the server that should match the repo. */
  path: string;
  /** Commit that should be on the server (default: last marked deploy, or HEAD). */
  ref?: string;
  /** Repo paths that are not expected on the server. */
  ignore?: string[];
  /** Server paths to skip when looking for files that are not in git. */
  remoteExclude?: string[];
  timeoutSeconds?: number;
}

export interface DriftResult {
  ref: string;
  refLabel: string;
  checked: number;
  /** Tracked files whose content on the server differs from git. */
  modified: string[];
  /** Tracked files that are not on the server. */
  missing: string[];
  /** Files on the server that git doesn't know about and doesn't ignore. */
  extra: string[];
}

const DEFAULT_REMOTE_EXCLUDE = ['node_modules', '.next', '.next.old', '.git', '.cache', 'staging'];

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function sha(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function stripCr(buf: Buffer): Buffer {
  return Buffer.from(buf.filter((b) => b !== 0x0d));
}

/** Reads many blobs from git in one process: `git cat-file --batch`. */
function readBlobs(root: string, ref: string, paths: string[]): Map<string, Buffer> {
  const input = paths.map((p) => `${ref}:${p}`).join('\n') + '\n';
  const r = spawnSync('git', ['cat-file', '--batch'], { cwd: root, input, maxBuffer: 1024 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git cat-file falló: ${r.stderr?.toString().slice(0, 200)}`);
  const out = r.stdout as Buffer;
  const blobs = new Map<string, Buffer>();
  let pos = 0;
  for (const p of paths) {
    const nl = out.indexOf(0x0a, pos);
    const header = out.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) continue; // "missing"
    const size = Number(m[2]);
    blobs.set(p, out.subarray(pos, pos + size));
    pos += size + 1;
  }
  return blobs;
}

function ssh(host: string, command: string, input: string, timeoutSeconds: number): string {
  const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, command], {
    input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: timeoutSeconds * 1000,
  });
  if (r.error) throw new Error(`No pude ejecutar ssh: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`ssh ${host} falló (código ${r.status}): ${(r.stderr || '').trim().slice(0, 300)}`);
  return r.stdout;
}

// Prints "<raw sha> <sha without CR> <path>" per file, or "MISSING - <path>". Hashing both lets CRLF/LF
// differences between Windows checkouts and the server count as equal.
const HASH_SCRIPT = `while IFS= read -r f; do
  if [ -f "$f" ]; then
    r=$(sha256sum < "$f"); n=$(tr -d '\\r' < "$f" | sha256sum)
    printf '%s %s %s\\n' "\${r%% *}" "\${n%% *}" "$f"
  else
    printf 'MISSING - %s\\n' "$f"
  fi
done`;

/** Git Bash on Windows rewrites "/home/x" into "C:/Program Files/Git/home/x"; undo it for remote paths. */
export function unmangleRemotePath(p: string): string {
  const m = /^[A-Za-z]:[\\/](?:Program Files[\\/])?Git([\\/].*)$/.exec(p);
  return m ? m[1].replace(/\\/g, '/') : p;
}

export function drift(opts: DriftOptions): DriftResult {
  const root = repoRoot(opts.cwd);
  opts = { ...opts, path: unmangleRemotePath(opts.path) };
  const timeout = opts.timeoutSeconds ?? 300;
  let ref = opts.ref;
  let refLabel = ref ?? '';
  if (!ref) {
    const deployed = git(root, ['rev-parse', '--verify', '-q', `${DEPLOY_REF}^{commit}`], true).trim();
    ref = deployed || 'HEAD';
    refLabel = deployed ? `último deploy (${deployed.slice(0, 7)})` : 'HEAD (no hay deploy marcado)';
  }
  const sha1 = git(root, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();

  const tracked = git(root, ['-c', 'core.quotepath=off', 'ls-tree', '-r', '--name-only', sha1])
    .split('\n')
    .filter(Boolean)
    .filter((p) => !matchesAny(p, opts.ignore ?? []));
  const blobs = readBlobs(root, sha1, tracked);

  const remote = ssh(opts.ssh, `cd ${shQuote(opts.path)} && bash -c ${shQuote(HASH_SCRIPT)}`, tracked.join('\n') + '\n', timeout);
  const modified: string[] = [];
  const missing: string[] = [];
  for (const line of remote.split('\n')) {
    if (!line) continue;
    const m = /^(\S+) (\S+) (.*)$/.exec(line);
    if (!m) continue;
    const [, raw, normalized, path] = m;
    if (raw === 'MISSING') {
      missing.push(path);
      continue;
    }
    const blob = blobs.get(path);
    if (!blob) continue;
    if (sha(blob) === raw || sha(stripCr(blob)) === normalized) continue;
    modified.push(path);
  }

  const excludes = [...DEFAULT_REMOTE_EXCLUDE, ...(opts.remoteExclude ?? [])]
    .map((e) => `-not -path ${shQuote(`./${e}/*`)}`)
    .join(' ');
  const listed = ssh(opts.ssh, `cd ${shQuote(opts.path)} && find . -type f ${excludes} | head -20000`, '', timeout)
    .split('\n')
    .map((l) => l.replace(/^\.\//, ''))
    .filter(Boolean);
  const trackedSet = new Set(tracked);
  const candidates = listed.filter((p) => !trackedSet.has(p));
  let ignored = new Set<string>();
  if (candidates.length) {
    const r = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], { cwd: root, input: candidates.join('\n') + '\n', encoding: 'utf8' });
    ignored = new Set((r.stdout || '').split('\n').filter(Boolean));
  }
  const extra = candidates.filter((p) => !ignored.has(p) && !matchesAny(p, opts.ignore ?? []));

  return { ref: sha1, refLabel, checked: tracked.length, modified, missing, extra };
}

export function renderDrift(r: DriftResult, host: string, path: string): string {
  const out: string[] = [];
  const total = r.modified.length + r.missing.length + r.extra.length;
  out.push(`tollbar drift · ${host}:${path} contra ${r.refLabel} · ${r.checked} archivos de git`);
  out.push('');
  if (!total) {
    out.push('[OK] El servidor coincide con git.');
    return out.join('\n');
  }
  out.push(`[DRIFT] El servidor no coincide con git en ${total} archivos.`);
  const list = (title: string, items: string[], hint: string) => {
    if (!items.length) return;
    out.push('', `${title} (${items.length}): ${hint}`);
    for (const i of items.slice(0, 30)) out.push(`  ${i}`);
    if (items.length > 30) out.push(`  … y ${items.length - 30} más`);
  };
  list('Modificados en el servidor', r.modified, 'alguien los editó a mano, o el deploy anterior no fue este commit. Si deployás, esos cambios se pierden.');
  list('Faltan en el servidor', r.missing, 'están en git pero no en el servidor.');
  list('Solo en el servidor', r.extra, 'no están en git. Revisá que no sean archivos inyectados (pasa en sitios hackeados).');
  return out.join('\n');
}
