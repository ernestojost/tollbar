import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outcomeOf } from '../src/stats.ts';
import { parseLearnings } from '../src/learnings.ts';
import { runEval } from '../src/eval.ts';
import { claudeStop, installHook } from '../src/hook.ts';

function repo(): { dir: string; sh: (...a: string[]) => string; done: () => void } {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-m-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  return { dir, sh, done: () => rmSync(parent, { recursive: true, force: true }) };
}

test('outcomeOf: fixed, open, false alarm', () => {
  const r = repo();
  try {
    writeFileSync(join(r.dir, 'a.js'), 'const x = 1;\nel.innerHTML = name;\n');
    const f = { id: 'aaaaaaaaaaaa', file: 'a.js', line: 2, severity: 'major', category: 'security', source: 'rule', rule: 'js-inner-html', title: 't', evidence: 'el.innerHTML = name;' } as const;
    const none = parseLearnings('');
    assert.equal(outcomeOf(f, r.dir, none), 'open');
    writeFileSync(join(r.dir, 'a.js'), 'const x = 1;\nel.textContent = name;\n');
    assert.equal(outcomeOf(f, r.dir, none), 'fixed');
    assert.equal(outcomeOf(f, r.dir, parseLearnings('<!-- fp:aaaaaaaaaaaa -->')), 'false-alarm');
    assert.equal(outcomeOf({ ...f, file: 'gone.js' }, r.dir, none), 'fixed');
    writeFileSync(join(r.dir, 'k.js'), 'const k = "sk-ant-real-key-here";\n');
    assert.equal(outcomeOf({ ...f, file: 'k.js', evidence: 'const k = "[SECRETO-OCULTO]";' }, r.dir, none), 'open');
  } finally {
    r.done();
  }
});

test('eval: a bug introduced and later fixed is found by blame and caught by a rule', async () => {
  const r = repo();
  try {
    writeFileSync(join(r.dir, 'package.json'), '{"name":"x"}\n');
    r.sh('add', '-A');
    r.sh('commit', '-qm', 'base');
    writeFileSync(join(r.dir, 'ui.js'), 'export function show(el, name) {\n  el.innerHTML = `<b>${name}</b>`;\n}\n');
    r.sh('add', '-A');
    r.sh('commit', '-qm', 'feat: mostrar nombre');
    writeFileSync(join(r.dir, 'ui.js'), 'export function show(el, name) {\n  el.textContent = name;\n}\n');
    r.sh('add', '-A');
    r.sh('commit', '-qm', 'fix: XSS en show');
    const out = await runEval({ cwd: r.dir, limit: 5, ai: false });
    assert.equal(out.evaluated, 1);
    assert.equal(out.caught, 1);
    assert.equal(out.cases[0].file, 'ui.js');
    assert.deepEqual(out.cases[0].lines, [2]);
    assert.equal(out.cases[0].finding?.title.includes('HTML'), true);
  } finally {
    r.done();
  }
});

test('hook in a workspace folder: reviews only repos touched recently', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'tollbar-ws-'));
  const mk = (rel: string) => {
    const d = join(ws, rel);
    mkdirSync(d, { recursive: true });
    const sh = (...a: string[]) => execFileSync('git', a, { cwd: d, encoding: 'utf8' });
    sh('init', '-q');
    sh('config', 'user.email', 't@t');
    sh('config', 'user.name', 't');
    writeFileSync(join(d, 'package.json'), '{"name":"x"}\n');
    sh('add', '-A');
    sh('commit', '-qm', 'base');
    return d;
  };
  try {
    const active = mk('app');
    const stale = mk('juegos/viejo');
    mk('limpio');
    mkdirSync(join(ws, 'node_modules', 'pkg', '.git'), { recursive: true });
    writeFileSync(join(active, 'ui.js'), 'el.innerHTML = `<b>${x}</b>`;\n');
    writeFileSync(join(stale, 'ui.js'), 'el.innerHTML = `<b>${y}</b>`;\n');
    const old = new Date(Date.now() - 3 * 3600_000);
    utimesSync(join(stale, 'ui.js'), old, old);

    const d = await claudeStop({ cwd: ws }, { ai: false, gate: 'major' });
    assert.equal(d.block, true);
    assert.match(d.reason!, /ui\.js:1/);
    assert.equal(d.result?.root.replace(/\\/g, '/').toLowerCase(), active.replace(/\\/g, '/').toLowerCase());
    assert.doesNotMatch(d.reason!, /viejo/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('hook: blocks on serious findings, never twice, and installs idempotently', async () => {
  const r = repo();
  try {
    writeFileSync(join(r.dir, 'package.json'), '{"name":"x"}\n');
    r.sh('add', '-A');
    r.sh('commit', '-qm', 'base');
    assert.equal((await claudeStop({ cwd: r.dir }, { ai: false, gate: 'major' })).skipped, 'no hay cambios sin commitear');
    writeFileSync(join(r.dir, 'ui.js'), 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n');
    const d = await claudeStop({ cwd: r.dir, stop_hook_active: false }, { ai: false, gate: 'major' });
    assert.equal(d.block, true);
    assert.match(d.reason!, /ui\.js:1/);
    assert.match(d.reason!, /no lo ignores por tu cuenta/);
    assert.equal((await claudeStop({ cwd: r.dir, stop_hook_active: true }, { ai: false, gate: 'major' })).block, false);
    assert.equal((await claudeStop({ cwd: r.dir }, { ai: false, gate: 'critical' })).block, false);

    mkdirSync(join(r.dir, '.claude'));
    writeFileSync(join(r.dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm test)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo otro' }] }] } }));
    installHook(r.dir, { ai: false, local: false });
    const again = installHook(r.dir, { ai: true, local: false });
    assert.equal(again.replaced, true);
    const s = JSON.parse(readFileSync(join(r.dir, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual(s.permissions, { allow: ['Bash(npm test)'] });
    const cmds = s.hooks.Stop.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    assert.deepEqual(cmds, ['echo otro', 'tollbar hook claude-stop --ai']);
  } finally {
    r.done();
  }
});
