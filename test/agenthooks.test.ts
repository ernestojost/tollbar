import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentHookIn, agentHooksPath, installAgentHook, uninstallAgentHook } from '../src/hook.ts';

const BIN = fileURLToPath(new URL('../bin/tollbar.mjs', import.meta.url));
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-ah-'));
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'package.json'), '{"name":"x"}\n');
  sh('add', '-A');
  sh('commit', '-qm', 'base');
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('Codex: hooks.json gets the Stop and SessionStart hooks, keeps the rest, and comes out cleanly', () => {
  const p = project();
  try {
    const path = agentHooksPath('codex', p.dir, false);
    assert.equal(path, join(p.dir, '.codex', 'hooks.json'));
    mkdirSync(join(p.dir, '.codex'));
    writeFileSync(path, JSON.stringify({ description: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo other' }] }] } }));

    const first = installAgentHook('codex', p.dir, { ai: false, global: false });
    assert.equal(first.replaced, false);
    let h = read(path);
    assert.equal(h.description, 'mine');
    assert.deepEqual(
      h.hooks.Stop.flatMap((g: any) => g.hooks.map((x: any) => x.command)),
      ['echo other', 'tollbar hook claude-stop'],
    );
    assert.equal(h.hooks.SessionStart[0].hooks[0].command, 'tollbar hook session-start');
    assert.deepEqual(agentHookIn('codex', path), { ai: false });

    const again = installAgentHook('codex', p.dir, { ai: true, global: false });
    assert.equal(again.replaced, true);
    h = read(path);
    assert.equal(h.hooks.Stop.flatMap((g: any) => g.hooks).filter((x: any) => x.command.startsWith('tollbar')).length, 1, 'never twice');
    assert.deepEqual(agentHookIn('codex', path), { ai: true });

    const out = uninstallAgentHook('codex', p.dir, { global: false });
    assert.deepEqual([out.removed, out.deleted], [2, false]);
    assert.deepEqual(read(path), { description: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo other' }] }] } });
  } finally {
    p.done();
  }
});

test('Codex: --global writes to CODEX_HOME; a file tollbar created is deleted when emptied', () => {
  const p = project();
  const saved = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = join(p.dir, 'codex-home');
    const r = installAgentHook('codex', p.dir, { ai: false, global: true });
    assert.equal(r.path, join(p.dir, 'codex-home', 'hooks.json'));
    assert.ok(existsSync(r.path));
    const out = uninstallAgentHook('codex', p.dir, { global: true });
    assert.equal(out.deleted, true);
    assert.equal(existsSync(r.path), false);
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
    p.done();
  }
});

test('Cursor: version 1, flat entries, sent back at most once a turn', () => {
  const p = project();
  try {
    const path = agentHooksPath('cursor', p.dir, false);
    mkdirSync(join(p.dir, '.cursor'));
    writeFileSync(path, JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: './format.sh' }], stop: [{ command: './audit.sh' }] } }));
    installAgentHook('cursor', p.dir, { ai: false, global: false });
    const r = installAgentHook('cursor', p.dir, { ai: true, global: false });
    assert.equal(r.replaced, true);
    const h = read(path);
    assert.equal(h.version, 1);
    assert.deepEqual(h.hooks.afterFileEdit, [{ command: './format.sh' }]);
    assert.deepEqual(h.hooks.stop, [{ command: './audit.sh' }, { command: 'tollbar hook claude-stop --ai', timeout: 300, loop_limit: 1 }]);
    assert.deepEqual(h.hooks.sessionStart, [{ command: 'tollbar hook session-start', timeout: 10 }]);
    assert.deepEqual(agentHookIn('cursor', path), { ai: true });

    const out = uninstallAgentHook('cursor', p.dir, { global: false });
    assert.equal(out.removed, 2);
    assert.deepEqual(read(path), { version: 1, hooks: { afterFileEdit: [{ command: './format.sh' }], stop: [{ command: './audit.sh' }] } });

    // A file with nothing but tollbar's hooks (and the version) goes away.
    rmSync(path);
    installAgentHook('cursor', p.dir, { ai: false, global: false });
    assert.equal(uninstallAgentHook('cursor', p.dir, { global: false }).deleted, true);
  } finally {
    p.done();
  }
});

test('Cursor stop input through the CLI: the answer carries followup_message too', async () => {
  const p = project();
  try {
    writeFileSync(join(p.dir, 'ui.js'), 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n');
    const env: NodeJS.ProcessEnv = { ...process.env, TOLLBAR_SESSIONS_DIR: join(p.dir, '.sessions'), TOLLBAR_CONFIG: join(p.dir, 'none.yml') };
    for (const k of Object.keys(env)) if (/^tollbar_(plugin|inner)$/i.test(k)) delete env[k];
    const run = (input: unknown) =>
      new Promise<string>((res) => {
        const c = spawn(process.execPath, [BIN, 'hook', 'claude-stop'], { cwd: p.dir, env });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.stderr.resume();
        c.on('close', () => res(out));
        c.stdin.end(JSON.stringify(input));
      });
    const cursor = JSON.parse(await run({ conversation_id: 'c-cli', workspace_roots: [p.dir], status: 'completed', loop_count: 0, cursor_version: '2.0' }));
    assert.equal(cursor.decision, 'block');
    assert.equal(cursor.followup_message, cursor.reason);
    assert.match(cursor.reason, /ui\.js:1/);
    const claude = JSON.parse(await run({ session_id: 'cc-cli', cwd: p.dir }));
    assert.equal(claude.decision, 'block');
    assert.equal(claude.followup_message, undefined, 'only for Cursor');
  } finally {
    p.done();
  }
});
