#!/usr/bin/env node
// tollbar's Claude Code plugin: hands one hook event to the tollbar CLI installed on this machine.
// Plain JavaScript, no dependencies: it has to work when tollbar itself is missing.
// It never blocks and never fails a session: only tollbar's own JSON answer can stop the agent.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The events the plugin forwards, with how long tollbar may take (a little under the hook timeouts). */
export const EVENTS = { 'session-start': 8_000, 'claude-stop': 290_000 };
export const MIN_CLI = '0.3.25';

/** Every tollbar command on the PATH, in PATH order. Nothing is run. */
export function findTollbars(env = process.env, platform = process.platform) {
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const names = platform === 'win32' ? ['tollbar.cmd', 'tollbar.exe', 'tollbar.bat'] : ['tollbar'];
  const out = [];
  for (const dir of dirs) {
    for (const name of names) {
      const p = join(dir, name);
      if (existsSync(p) && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

/** The first tollbar command on the PATH, if there is one. */
export function findTollbar(env = process.env, platform = process.platform) {
  return findTollbars(env, platform)[0];
}

/** Which tollbar version a command runs: the package.json above the script it starts. undefined: can't tell. */
export function cliVersion(found) {
  try {
    let dir = dirname(/\.cmd$/i.test(found) ? (shimTarget(found) ?? found) : realpathSync(found));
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

/** -1, 0 or 1, comparing x.y.z numerically (anything after a dash is ignored). */
export function compareVersions(a, b) {
  const pa = String(a).split('-')[0].split('.').map(Number);
  const pb = String(b).split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * With several tollbar installs on the PATH (an old global one and a newer one, say), the newest one;
 * the first one when no version can be read.
 */
export function pickTollbar(found) {
  let best;
  for (const path of found) {
    const version = cliVersion(path);
    if (!best || (version && (!best.version || compareVersions(version, best.version) > 0))) best = { path, version };
  }
  return best;
}

/** Whether this folder's (or the user's) Claude Code settings already run tollbar's Stop hook themselves. */
export function settingsRunTollbar(env = process.env) {
  const files = [];
  if (env.CLAUDE_PROJECT_DIR) files.push(join(env.CLAUDE_PROJECT_DIR, '.claude', 'settings.local.json'), join(env.CLAUDE_PROJECT_DIR, '.claude', 'settings.json'));
  files.push(join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'));
  for (const file of files) {
    try {
      const stop = JSON.parse(readFileSync(file, 'utf8'))?.hooks?.Stop;
      for (const group of Array.isArray(stop) ? stop : []) {
        for (const h of Array.isArray(group?.hooks) ? group.hooks : []) {
          if (typeof h?.command === 'string' && h.command.trim().startsWith('tollbar hook claude-stop')) return true;
        }
      }
    } catch {
      // missing or broken settings: it says nothing about tollbar
    }
  }
  return false;
}

/** The script an npm .cmd shim runs (same rule as src/which.ts), so no shell is needed on Windows. */
export function shimTarget(shim) {
  try {
    const line = readFileSync(shim, 'utf8').split(/\r?\n/).find((l) => l.includes('%*'));
    const paths = [...(line ?? '').matchAll(/"%~?dp0%?\\([^"]+)"/gi)].map((m) => m[1]);
    const last = paths.filter((p) => !/\\node\.exe$|^node\.exe$/i.test(p)).pop();
    const full = last ? join(dirname(shim), last) : undefined;
    return full && existsSync(full) ? full : undefined;
  } catch {
    return undefined;
  }
}

export function isOn(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

function noticePath(env) {
  return join(env.CLAUDE_PLUGIN_DATA || join(homedir(), '.tollbar'), 'notice.json');
}

/** Says something to the person (never to the agent), once per kind. */
function tellOnce(env, kind, message) {
  const path = noticePath(env);
  let told = {};
  try {
    told = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // no notice file yet (or a broken one): nothing was said so far
  }
  if (told[kind]) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...told, [kind]: new Date().toISOString() }), 'utf8');
  } catch {
    return; // can't remember that it was said: better silent than repeated in every session
  }
  process.stdout.write(JSON.stringify({ systemMessage: message }) + '\n');
}

function forget(env) {
  try {
    rmSync(noticePath(env), { force: true });
  } catch {
    // can't delete it: at worst a notice stays remembered, never shown twice
  }
}

function pluginVersion() {
  try {
    const manifest = join(dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json');
    return String(JSON.parse(readFileSync(manifest, 'utf8')).version || '1');
  } catch {
    return '1';
  }
}

export function run(event, env = process.env) {
  // TOLLBAR_INNER: tollbar's own call to claude, which may load this plugin too. Never review it.
  if (!Object.hasOwn(EVENTS, event) || env.TOLLBAR_INNER) return 0;
  const pick = pickTollbar(findTollbars(env));
  const found = pick?.path;
  if (!found) {
    if (event === 'session-start') {
      tellOnce(
        env,
        'missing',
        "tollbar plugin: the tollbar command isn't installed, so nothing is being reviewed.\nInstall it once: npm install -g @ernestojost/tollbar   (Node.js 20+). This message is shown only once.",
      );
    }
    return 0;
  }
  const old = pick.version && compareVersions(pick.version, MIN_CLI) < 0;
  // A tollbar older than 0.3.17 doesn't know the plugin: if the settings run it too, it would review twice.
  if (event === 'claude-stop' && old && compareVersions(pick.version, '0.3.17') < 0 && settingsRunTollbar(env)) return 0;
  const args = ['hook', event, ...(event === 'claude-stop' && isOn(env.CLAUDE_PLUGIN_OPTION_AI) ? ['--ai'] : [])];
  const opts = { stdio: 'inherit', windowsHide: true, timeout: EVENTS[event], env: { ...env, TOLLBAR_PLUGIN: pluginVersion() } };
  const script = /\.cmd$/i.test(found) ? shimTarget(found) : undefined;
  const startedAt = Date.now();
  const r = script
    ? spawnSync(process.execPath, [script, ...args], opts)
    : /\.(cmd|bat)$/i.test(found)
      ? spawnSync(`"${found}" ${args.join(' ')}`, { ...opts, shell: true }) // fixed words only: nothing to quote
      : spawnSync(found, args, opts);
  if (env.TOLLBAR_HOOK_LOG) {
    try {
      writeFileSync(env.TOLLBAR_HOOK_LOG, `${new Date().toISOString()} plugin ${event} ai=${env.CLAUDE_PLUGIN_OPTION_AI ?? ''} tollbar=${found} status=${r.status}\n`, { flag: 'a' });
    } catch {
      // the log is only for debugging: never let it get in the way
    }
  }
  if (r.error) return 0;
  if (event === 'session-start') {
    // A tollbar that knows the plugin notes it in ~/.tollbar/plugin.json on every session start.
    const beat = env.TOLLBAR_PLUGIN_FILE || join(homedir(), '.tollbar', 'plugin.json');
    let fresh = false;
    try {
      fresh = statSync(beat).mtimeMs >= startedAt - 2_000;
    } catch {
      // no beat file: this tollbar doesn't know the plugin (older than MIN_CLI)
    }
    if (fresh && !old) forget(env);
    else {
      // Said once per version found: updating to another old one says it again.
      const which = pick.version ? `tollbar ${pick.version} (${found})` : `your tollbar (${found})`;
      tellOnce(
        env,
        `old:${pick.version ?? 'unknown'}`,
        `tollbar plugin: ${which} is older than ${MIN_CLI}. It still reviews, but it can't tell this session's changes from another session's, and a repo that also has "tollbar hook install" may get reviewed twice. Update: npm install -g @ernestojost/tollbar@latest`,
      );
    }
  }
  // Exit code 2 would block the agent with stderr as the reason: only tollbar's JSON may do that.
  return r.status === 2 ? 1 : (r.status ?? 0);
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  let code = 0;
  try {
    code = run(process.argv[2]);
  } catch {
    code = 0;
  }
  process.exit(code);
}
