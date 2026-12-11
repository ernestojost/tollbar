import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

export interface Resolved {
  cmd: string;
  /** Arguments that go before the caller's own (the script, when the command is a node script). */
  args: string[];
}

/**
 * How to start a command without a shell. On Windows, an npm-installed CLI is a `.cmd` shim, and
 * Node refuses to spawn `.cmd` files without a shell (and a shell would mangle long JSON arguments).
 * So the shim is read and the program it points at is started directly: `node <script>` or the `.exe`.
 * Elsewhere, and when nothing better is found, the name is used as is.
 */
export function resolveCommand(name: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): Resolved {
  if (platform !== 'win32') return { cmd: name, args: [] };
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const exe = join(dir, `${name}.exe`);
    if (existsSync(exe)) return { cmd: exe, args: [] };
    const shim = join(dir, `${name}.cmd`);
    if (existsSync(shim)) {
      const target = shimTarget(shim, dir);
      if (target?.toLowerCase().endsWith('.exe')) return { cmd: target, args: [] };
      if (target) return { cmd: process.execPath, args: [target] };
    }
  }
  return { cmd: name, args: [] };
}

/** Whether a command can be found on the PATH (on Windows also as .exe, .cmd, .ps1...). Nothing is run. */
export function onPath(name: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean), '.ps1'] : [''];
  return dirs.some((dir) => exts.some((ext) => existsSync(join(dir, name + ext.toLowerCase())) || existsSync(join(dir, name + ext))));
}

/** The program an npm cmd-shim runs: the last "%dp0%\..." path on the line that passes %*. */
export function shimTarget(shimPath: string, dir: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(shimPath, 'utf8');
  } catch {
    return undefined;
  }
  const line = text.split(/\r?\n/).find((l) => l.includes('%*'));
  if (!line) return undefined;
  const paths = [...line.matchAll(/"%~?dp0%?\\([^"]+)"/gi)].map((m) => m[1]);
  const last = paths.filter((p) => !/\\node\.exe$|^node\.exe$/i.test(p)).pop();
  if (!last) return undefined;
  const full = join(dir, last);
  return existsSync(full) ? full : undefined;
}

/** -1, 0 or 1, comparing x.y.z numerically (anything after a dash is ignored). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('-')[0].split('.').map(Number);
  const pb = b.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The tollbar version a command runs: the package.json above the script it starts. undefined: can't tell. */
export function tollbarVersionAt(command: string): string | undefined {
  try {
    let dir = dirname(/\.cmd$/i.test(command) ? (shimTarget(command, dirname(command)) ?? command) : realpathSync(command));
    for (let i = 0; i < 4; i++) {
      const pkg = join(dir, 'package.json');
      if (existsSync(pkg)) {
        const j = JSON.parse(readFileSync(pkg, 'utf8'));
        return j.name === '@ernestojost/tollbar' && typeof j.version === 'string' ? j.version : undefined;
      }
      dir = dirname(dir);
    }
  } catch {
    // an odd shim or an unreadable package.json: the version stays unknown
  }
  return undefined;
}

/**
 * Every tollbar install this machine may run, in PATH order. On Windows npm's global folder is added
 * even when this shell doesn't have it on its PATH: that's the one PowerShell, VS Code and the agents'
 * hooks usually find, while Git Bash (with nvm, say) may find another one.
 */
export function tollbarInstalls(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Array<{ path: string; version?: string }> {
  const win = platform === 'win32';
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean);
  if (win && env.APPDATA) dirs.push(join(env.APPDATA, 'npm'));
  const names = win ? ['tollbar.cmd', 'tollbar.exe'] : ['tollbar'];
  const seen = new Set<string>();
  const out: Array<{ path: string; version?: string }> = [];
  for (const dir of dirs) {
    for (const name of names) {
      const p = join(dir, name);
      const key = win ? p.toLowerCase() : p;
      if (seen.has(key) || !existsSync(p)) continue;
      seen.add(key);
      out.push({ path: p, version: tollbarVersionAt(p) });
    }
  }
  return out;
}
