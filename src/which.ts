import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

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
