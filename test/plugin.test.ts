import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeStop, installHook } from '../src/hook.ts';
import { answersFromFlags, defaultHooks, detect, plan, type Detected } from '../src/setup.ts';
import { collectStatus, renderStatus } from '../src/status.ts';
import { VERSION } from '../src/version.ts';
import { onPath, resolveCommand, shimTarget as cliShimTarget } from '../src/which.ts';
// @ts-ignore: plain JavaScript on purpose (it must run without tollbar's dependencies)
import { compareVersions, EVENTS, pickTollbar, settingsRunTollbar, shimTarget } from '../plugin/scripts/run.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(ROOT, 'bin', 'tollbar.mjs');
const RUN = join(ROOT, 'plugin', 'scripts', 'run.mjs');
const json = (p: string) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
const WIN = process.platform === 'win32';

// ---------------------------------------------------------------------------
// The plugin's own files

test('plugin: versions in sync (package.json, src/version.ts, plugin.json)', () => {
  assert.equal(json('package.json').version, VERSION);
  assert.equal(json('plugin/.claude-plugin/plugin.json').version, VERSION, 'bump plugin/.claude-plugin/plugin.json with every release');
  assert.match(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), new RegExp(`^## ${VERSION.replaceAll('.', '\\.')} — `, 'm'), 'add this version to CHANGELOG.md');
});

test('plugin: manifest', () => {
  const m = json('plugin/.claude-plugin/plugin.json');
  assert.equal(m.name, 'tollbar');
  const known = ['name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'userConfig'];
  assert.deepEqual(Object.keys(m).filter((k) => !known.includes(k)), []);
  assert.equal(m.engines, undefined, 'engines breaks older Claude Code versions');
  assert.deepEqual(Object.keys(m.userConfig), ['ai']);
  const ai = m.userConfig.ai;
  assert.equal(ai.type, 'boolean');
  assert.equal(ai.default, false);
  assert.ok(ai.title && ai.description);
  assert.equal(ai.options, undefined, 'options needs Claude Code 2.1.271+');
  assert.equal(ai.sensitive, undefined);
});

test('plugin: marketplace', () => {
  const mk = json('.claude-plugin/marketplace.json');
  assert.equal(mk.name, 'tollbar');
  assert.ok(mk.owner?.name);
  assert.equal(mk.plugins.length, 1);
  const [p] = mk.plugins;
  assert.equal(p.name, json('plugin/.claude-plugin/plugin.json').name);
  assert.equal(p.source, './plugin');
  assert.equal(p.version, undefined, 'the version lives in plugin.json only');
});

test('plugin: hooks.json runs the launcher in a form sh and PowerShell both accept', () => {
  const h = json('plugin/hooks/hooks.json');
  assert.ok(h.hooks, 'needs the "hooks" wrapper');
  assert.deepEqual(Object.keys(h.hooks).sort(), ['SessionStart', 'Stop']);
  const expect: Record<string, [string, number]> = { SessionStart: ['session-start', 10], Stop: ['claude-stop', 300] };
  for (const [event, [arg, timeout]] of Object.entries(expect)) {
    const [group] = h.hooks[event];
    assert.equal(group.hooks.length, 1);
    const [entry] = group.hooks;
    assert.equal(entry.type, 'command');
    assert.equal(entry.command, `node "\${CLAUDE_PLUGIN_ROOT}/scripts/run.mjs" ${arg}`);
    assert.equal(entry.args, undefined);
    assert.equal(entry.timeout, timeout);
    assert.ok(arg in EVENTS);
    assert.ok(EVENTS[arg] < timeout * 1000, 'tollbar must be cut before Claude Code cuts the hook');
  }
  assert.doesNotMatch(JSON.stringify(h), /user_config\./);
});

test('plugin: folder holds only the wiring', () => {
  const dir = join(ROOT, 'plugin');
  assert.ok(existsSync(join(dir, 'scripts', 'run.mjs')));
  assert.ok(existsSync(join(dir, 'skills', 'review', 'SKILL.md')));
  for (const f of ['bin', 'CLAUDE.md', 'package.json', 'commands', '.mcp.json']) assert.equal(existsSync(join(dir, f)), false, `${f} in plugin/`);
  assert.deepEqual(readdirSync(dir).sort(), ['.claude-plugin', 'README.md', 'hooks', 'scripts', 'skills']);
});

test('plugin: the review skill runs only tollbar review and never ignores findings itself', () => {
  const text = readFileSync(join(ROOT, 'plugin', 'skills', 'review', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  assert.match(fm, /^description: \S/m);
  assert.match(fm, /^disable-model-invocation: true$/m);
  assert.match(fm, /^allowed-tools: Bash\(tollbar review \*\)$/m);
  assert.equal(text.split('$ARGUMENTS').length - 1, 1);
  assert.match(text, /Never run `tollbar ignore`/);
});

// ---------------------------------------------------------------------------
// The launcher (plugin/scripts/run.mjs), run for real

function launcherSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-pl-'));
  const bin = join(dir, 'bin');
  const empty = join(dir, 'empty');
  mkdirSync(bin);
  mkdirSync(empty);
  // A fake tollbar: notes what it got, prints FAKE_OUT, exits with FAKE_EXIT, maybe writes the beat.
  const fake = join(dir, 'fake.mjs');
  writeFileSync(
    fake,
    `import { readFileSync, writeFileSync } from 'node:fs';
let stdin = '';
try { stdin = readFileSync(0, 'utf8'); } catch { /* no stdin: record it as empty */ }
writeFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), stdin, plugin: process.env.TOLLBAR_PLUGIN ?? null }));
if (process.env.FAKE_BEAT) writeFileSync(process.env.TOLLBAR_PLUGIN_FILE, '{}');
if (process.env.FAKE_OUT) process.stdout.write(process.env.FAKE_OUT);
process.exit(Number(process.env.FAKE_EXIT || 0));
`,
  );
  if (WIN) {
    // The shape npm's cmd-shim writes.
    mkdirSync(join(bin, 'node_modules', 'fake'), { recursive: true });
    writeFileSync(join(bin, 'node_modules', 'fake', 'cli.mjs'), readFileSync(fake));
    writeFileSync(
      join(bin, 'tollbar.cmd'),
      '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake\\cli.mjs" %*\r\n',
    );
  } else {
    writeFileSync(join(bin, 'tollbar'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  }
  const run = (event: string, vars: Record<string, string>, opts: { path?: string; stdin?: string } = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (/^(path|tollbar_inner|claude_plugin_option_ai|tollbar_plugin)$/i.test(k)) delete env[k];
    Object.assign(env, { PATH: opts.path ?? bin, CLAUDE_PLUGIN_DATA: join(dir, 'data'), TOLLBAR_PLUGIN_FILE: join(dir, 'beat.json'), FAKE_LOG: join(dir, 'log.json') }, vars);
    rmSync(join(dir, 'log.json'), { force: true });
    const r = spawnSync(process.execPath, [RUN, event], { env, input: opts.stdin ?? '', encoding: 'utf8' });
    const log = existsSync(join(dir, 'log.json')) ? JSON.parse(readFileSync(join(dir, 'log.json'), 'utf8')) : undefined;
    return { status: r.status, stdout: r.stdout, log };
  };
  return { dir, bin, empty, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('launcher: without tollbar on the PATH it says so once and never blocks', () => {
  const l = launcherSetup();
  try {
    const first = l.run('session-start', {}, { path: l.empty });
    assert.equal(first.status, 0);
    const msg = JSON.parse(first.stdout.trim());
    assert.match(msg.systemMessage, /npm install -g @ernestojost\/tollbar/);
    assert.equal(msg.decision, undefined);
    const again = l.run('session-start', {}, { path: l.empty });
    assert.equal(again.status, 0);
    assert.equal(again.stdout, '');
    const stop = l.run('claude-stop', {}, { path: l.empty, stdin: '{"session_id":"s"}' });
    assert.equal(stop.status, 0);
    assert.equal(stop.stdout, '');
  } finally {
    l.done();
  }
});

test('launcher: passes the event, stdin and answer through untouched', () => {
  const l = launcherSetup();
  try {
    const answer = '{"decision":"block","reason":"fix it"}\n';
    const input = '{"session_id":"s1","cwd":"/x","stop_hook_active":false}';
    const r = l.run('claude-stop', { FAKE_OUT: answer }, { stdin: input });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, answer);
    assert.deepEqual(r.log.argv, ['hook', 'claude-stop']);
    assert.equal(r.log.stdin, input);
    assert.equal(r.log.plugin, VERSION);
  } finally {
    l.done();
  }
});

test('launcher: the ai option adds --ai to the Stop hook only', () => {
  const l = launcherSetup();
  try {
    for (const [value, ai] of [['true', true], ['1', true], ['false', false], ['', false]] as const) {
      const r = l.run('claude-stop', { CLAUDE_PLUGIN_OPTION_AI: value });
      assert.deepEqual(r.log.argv, ['hook', 'claude-stop', ...(ai ? ['--ai'] : [])], `ai=${value}`);
    }
    const s = l.run('session-start', { CLAUDE_PLUGIN_OPTION_AI: 'true', FAKE_BEAT: '1' });
    assert.deepEqual(s.log.argv, ['hook', 'session-start']);
  } finally {
    l.done();
  }
});

test('launcher: never exits 2, and stays out of tollbar\'s own calls', () => {
  const l = launcherSetup();
  try {
    assert.equal(l.run('claude-stop', { FAKE_EXIT: '2' }).status, 1);
    assert.equal(l.run('claude-stop', { FAKE_EXIT: '1' }).status, 1);
    const unknown = l.run('pre-push', {});
    assert.equal(unknown.status, 0);
    assert.equal(unknown.log, undefined);
    const inner = l.run('claude-stop', { TOLLBAR_INNER: '1' });
    assert.equal(inner.status, 0);
    assert.equal(inner.log, undefined);
  } finally {
    l.done();
  }
});

test('launcher: an older tollbar (no beat) is reported once; an up-to-date one clears it', () => {
  const l = launcherSetup();
  try {
    const old = l.run('session-start', {});
    assert.match(JSON.parse(old.stdout.trim()).systemMessage, /older than 0\.3\.25/);
    assert.equal(l.run('session-start', {}).stdout, '');
    const fresh = l.run('session-start', { FAKE_BEAT: '1' });
    assert.equal(fresh.stdout, '');
    assert.equal(existsSync(join(l.dir, 'data', 'notice.json')), false);
  } finally {
    l.done();
  }
});

test('launcher: shimTarget reads npm shims like src/which.ts does', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-shim-'));
  try {
    mkdirSync(join(dir, 'node_modules', '@ernestojost', 'tollbar', 'bin'), { recursive: true });
    const target = join(dir, 'node_modules', '@ernestojost', 'tollbar', 'bin', 'tollbar.mjs');
    writeFileSync(target, '');
    const shim = join(dir, 'tollbar.cmd');
    writeFileSync(shim, '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@ernestojost\\tollbar\\bin\\tollbar.mjs" %*\r\n');
    if (WIN) {
      assert.equal(shimTarget(shim), target);
      assert.equal(shimTarget(shim), cliShimTarget(shim, dir));
    } else {
      assert.equal(shimTarget(shim), cliShimTarget(shim, dir)); // backslashes don't make a path here: both undefined
    }
    assert.equal(shimTarget(join(dir, 'missing.cmd')), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The CLI when the plugin calls it

function repoSetup() {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-pr-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'package.json'), '{"name":"x"}\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  // The agent leaves an XSS uncommitted.
  writeFileSync(join(dir, 'ui.js'), 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n');
  const config = join(parent, 'config.yml');
  writeFileSync(config, 'ai:\n  provider: none\ncheck_registry: false\n');
  const claudeDir = join(parent, 'claude-user');
  mkdirSync(claudeDir);
  const env = (vars: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env, TOLLBAR_CONFIG: config, TOLLBAR_SESSIONS_DIR: join(parent, 'sessions'), CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_PROJECT_DIR: dir, TOLLBAR_PLUGIN_FILE: join(parent, 'beat.json') };
    for (const k of ['TOLLBAR_INNER', 'TOLLBAR_PLUGIN', 'CLAUDE_PLUGIN_OPTION_AI', 'TOLLBAR_HOOK_LOG']) delete e[k];
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete e[k];
      else e[k] = v;
    }
    return e;
  };
  // Async: never block the event loop while a child runs.
  const cli = (args: string[], vars: Record<string, string | undefined> = {}, stdin = '') =>
    new Promise<{ status: number | null; stdout: string }>((res) => {
      const c = spawn(process.execPath, [BIN, ...args], { cwd: dir, env: env(vars) });
      let stdout = '';
      c.stdout.on('data', (d) => (stdout += d));
      c.stderr.resume();
      c.on('close', (status) => res({ status, stdout }));
      c.stdin.end(stdin);
    });
  const stopInput = JSON.stringify({ session_id: 'p1', cwd: dir, stop_hook_active: false });
  return { parent, dir, sh, config, claudeDir, env, cli, stopInput, done: () => rmSync(parent, { recursive: true, force: true }) };
}

test('plugin call: steps aside when the folder has tollbar\'s own hook in its settings', async () => {
  const r = repoSetup();
  try {
    const plugin = { TOLLBAR_PLUGIN: VERSION };
    // No hook of its own: the plugin's call reviews and blocks, as the hook does.
    const alone = await r.cli(['hook', 'claude-stop'], plugin, r.stopInput);
    assert.equal(alone.status, 0);
    assert.equal(JSON.parse(alone.stdout).decision, 'block');

    rmSync(join(r.dir, '.git', 'tollbar'), { recursive: true, force: true });
    installHook(r.dir, { ai: false, local: true });
    const aside = await r.cli(['hook', 'claude-stop'], { ...plugin, TOLLBAR_SESSIONS_DIR: join(r.parent, 'sessions2') }, r.stopInput);
    assert.equal(aside.status, 0);
    assert.equal(aside.stdout, '');
    assert.equal(existsSync(join(r.dir, '.git', 'tollbar', 'last-review.json')), false);
    assert.equal(existsSync(join(r.dir, '.git', 'tollbar', 'history.jsonl')), false);

    // The settings hook itself (no TOLLBAR_PLUGIN) still reviews.
    const own = await r.cli(['hook', 'claude-stop'], { TOLLBAR_SESSIONS_DIR: join(r.parent, 'sessions3') }, r.stopInput);
    assert.equal(JSON.parse(own.stdout).decision, 'block');
  } finally {
    r.done();
  }
});

test('plugin call: also steps aside for tollbar\'s hook in the user\'s Claude Code settings', async () => {
  const r = repoSetup();
  try {
    writeFileSync(join(r.claudeDir, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'tollbar hook claude-stop --ai' }] }] } }));
    const aside = await r.cli(['hook', 'claude-stop'], { TOLLBAR_PLUGIN: VERSION }, r.stopInput);
    assert.equal(aside.stdout, '');
  } finally {
    r.done();
  }
});

test('plugin call: session-start writes the beat the launcher looks for', async () => {
  const r = repoSetup();
  try {
    const beat = join(r.parent, 'beat.json');
    await r.cli(['hook', 'session-start'], {}, JSON.stringify({ session_id: 'b1', cwd: r.dir }));
    assert.equal(existsSync(beat), false, 'not called by the plugin: nothing written');
    const out = await r.cli(['hook', 'session-start'], { TOLLBAR_PLUGIN: '0.3.17', CLAUDE_PLUGIN_OPTION_AI: 'true' }, JSON.stringify({ session_id: 'b2', cwd: r.dir }));
    assert.equal(out.stdout, '', 'SessionStart output goes to the agent: it must stay silent');
    const b = JSON.parse(readFileSync(beat, 'utf8'));
    assert.equal(b.plugin, '0.3.17');
    assert.equal(b.cli, VERSION);
    assert.equal(b.ai, true);
    assert.ok(Date.parse(b.at));
  } finally {
    r.done();
  }
});

test('plugin call: without personal settings, no npm lookups', async () => {
  const r = repoSetup();
  try {
    writeFileSync(join(r.dir, 'ui.js'), "import fmt from 'zz-tollbar-not-a-real-package-xyz';\nexport const f = () => fmt(1);\n");
    const out = await r.cli(['hook', 'claude-stop'], { TOLLBAR_PLUGIN: VERSION, TOLLBAR_CONFIG: join(r.parent, 'nope', 'config.yml') }, r.stopInput);
    assert.equal(out.status, 0);
    const last = JSON.parse(readFileSync(join(r.dir, '.git', 'tollbar', 'last-review.json'), 'utf8'));
    const rules = last.findings.map((f: { rule?: string }) => f.rule);
    assert.ok(rules.includes('undeclared-import'), rules.join(','));
    assert.ok(!rules.includes('phantom-import'));
    // And in-process: the option reaches the review whatever the settings say.
    writeFileSync(r.config, 'ai:\n  provider: none\ncheck_registry: true\n');
    const saved = { c: process.env.TOLLBAR_CONFIG, s: process.env.TOLLBAR_SESSIONS_DIR };
    process.env.TOLLBAR_CONFIG = r.config;
    process.env.TOLLBAR_SESSIONS_DIR = join(r.parent, 'sessions-in');
    try {
      writeFileSync(join(r.dir, 'ui.js'), 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n');
      const d = await claudeStop({ cwd: r.dir }, { ai: false, gate: 'major', checkRegistry: false });
      assert.equal(d.result?.config.checkRegistry, false);
    } finally {
      for (const [k, v] of [['TOLLBAR_CONFIG', saved.c], ['TOLLBAR_SESSIONS_DIR', saved.s]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  } finally {
    r.done();
  }
});

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('status: the plugin\'s line, and when it steps aside', async () => {
  const r = repoSetup();
  try {
    await withEnv({ TOLLBAR_CONFIG: r.config, CLAUDE_CONFIG_DIR: r.claudeDir, TOLLBAR_PLUGIN_FILE: join(r.parent, 'beat.json') }, async () => {
      assert.equal((await collectStatus(r.dir, { version: VERSION })).plugin, undefined);

      writeFileSync(join(r.claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'tollbar@tollbar': true } }));
      let s = await collectStatus(r.dir, { version: VERSION });
      assert.deepEqual({ enabled: s.plugin?.enabled, scope: s.plugin?.scope, yields: s.plugin?.yields }, { enabled: true, scope: 'user', yields: false });
      assert.match(renderStatus(s), /tollbar@tollbar activo; arranca con tu próxima sesión/);

      writeFileSync(join(r.parent, 'beat.json'), JSON.stringify({ plugin: '0.3.17', cli: VERSION, ai: true, at: new Date().toISOString() }));
      s = await collectStatus(r.dir, { version: VERSION });
      assert.match(renderStatus(s), /Claude Code Stop\s+activo para todos tus proyectos, con IA \(plugin tollbar@tollbar 0\.3\.17\)/);
      // The plugin counts as a Claude Code hook with AI (here the AI is none, so the request check is off).
      assert.equal(s.repo?.request, 'provider');

      installHook(r.dir, { ai: false, local: true });
      s = await collectStatus(r.dir, { version: VERSION });
      assert.equal(s.plugin?.yields, true);
      const text = renderStatus(s);
      assert.match(text, /activo, solo reglas[\s\S]*el plugin también está activo: acá se hace a un lado/);

      writeFileSync(join(r.dir, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'tollbar@tollbar': false } }));
      s = await collectStatus(r.dir, { version: VERSION });
      assert.deepEqual({ enabled: s.plugin?.enabled, scope: s.plugin?.scope }, { enabled: false, scope: 'local' });
      assert.match(renderStatus(s), /plugin apagado en esta carpeta/);
    });
  } finally {
    r.done();
  }
});

test('setup: with the plugin on, no Claude Code hook unless asked for', async () => {
  const det = (over: Partial<Detected> = {}): Detected => ({ cwd: '.', configPath: 'config.yml', config: {}, keys: {}, claude: '2.0.0', ...over });
  assert.equal(defaultHooks('personal', undefined, det()).claudeStop, 'rules');
  assert.equal(defaultHooks('personal', undefined, det({ plugin: { enabled: true } })).claudeStop, 'off');
  assert.equal(defaultHooks('personal', undefined, det({ plugin: { enabled: false } })).claudeStop, 'rules');

  const r = repoSetup();
  try {
    await withEnv({ TOLLBAR_CONFIG: r.config, CLAUDE_CONFIG_DIR: r.claudeDir, TOLLBAR_PLUGIN_FILE: join(r.parent, 'beat.json') }, async () => {
      writeFileSync(join(r.claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'tollbar@tollbar': true } }));
      const d = await detect(r.dir, { claude: () => '2.0.0', ollama: async () => undefined });
      assert.equal(d.plugin?.enabled, true);
      const p = plan(answersFromFlags({}, d), d);
      assert.equal(p.actions.filter((a) => a.kind === 'claude-stop').length, 0);
      assert.match(p.notes.join('\n'), /ya lo cubre el plugin de tollbar/);
      const asked = plan(answersFromFlags({ hooks: 'claude-stop:rules' }, d), d);
      assert.equal(asked.actions.filter((a) => a.kind === 'claude-stop' && a.op === 'install').length, 1);
    });
  } finally {
    r.done();
  }
});

test('hook install mentions the plugin when it is on', async () => {
  const r = repoSetup();
  try {
    const off = await r.cli(['hook', 'install', '--local']);
    assert.doesNotMatch(off.stdout, /plugin/);
    writeFileSync(join(r.claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'tollbar@tollbar': true } }));
    const on = await r.cli(['hook', 'install', '--local']);
    assert.match(on.stdout, /El plugin de tollbar ya revisa todos tus repos \(solo reglas\)\. En esta carpeta manda este hook/);
  } finally {
    r.done();
  }
});

test('claude plugin validate accepts the marketplace and the plugin', { skip: !onPath('claude') && 'claude is not installed' }, () => {
  for (const target of ['.', 'plugin']) {
    const { cmd, args } = resolveCommand('claude');
    // Its own config dir: test/.env points CLAUDE_CONFIG_DIR at a dummy path, and claude would create it.
    const env = { ...process.env, CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'tollbar-cc-')) };
    const r = spawnSync(cmd, [...args, 'plugin', 'validate', target], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, windowsHide: true, env });
    rmSync(env.CLAUDE_CONFIG_DIR, { recursive: true, force: true });
    assert.equal(r.status, 0, `${target}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /Validation passed/);
  }
});

test('launcher: with two tollbar installs it runs the newest; versions compare as numbers', () => {
  assert.equal(compareVersions('0.3.9', '0.3.25'), -1);
  assert.equal(compareVersions('0.3.25', '0.3.25'), 0);
  assert.equal(compareVersions('1.0.0-beta.1', '0.9.9'), 1);
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-pick-'));
  try {
    // Two npm-style installs: a shim in a bin folder, the package two levels down.
    const install = (name: string, version: string) => {
      const pkg = join(dir, name, 'node_modules', '@ernestojost', 'tollbar');
      mkdirSync(join(pkg, 'bin'), { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@ernestojost/tollbar', version }));
      writeFileSync(join(pkg, 'bin', 'tollbar.mjs'), '');
      if (WIN) {
        writeFileSync(join(dir, name, 'tollbar.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@ernestojost\\tollbar\\bin\\tollbar.mjs" %*\r\n');
        return join(dir, name, 'tollbar.cmd');
      }
      symlinkSync(join(pkg, 'bin', 'tollbar.mjs'), join(dir, name, 'tollbar'));
      return join(dir, name, 'tollbar');
    };
    const old = install('old', '0.3.16');
    const fresh = install('new', '0.3.25');
    assert.deepEqual(pickTollbar([old, fresh]), { path: fresh, version: '0.3.25' });
    assert.deepEqual(pickTollbar([fresh, old]), { path: fresh, version: '0.3.25' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launcher: knows when the folder\'s settings already run tollbar\'s Stop hook', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-set-'));
  try {
    const env = { CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: join(dir, 'home') } as NodeJS.ProcessEnv;
    assert.equal(settingsRunTollbar(env), false);
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'tollbar hook claude-stop --ai' }] }] } }));
    assert.equal(settingsRunTollbar(env), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
