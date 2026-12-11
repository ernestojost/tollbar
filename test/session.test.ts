import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeStop, installHook } from '../src/hook.ts';
import { headAt, loadSession, repoEntry, sessionStart } from '../src/session.ts';

function setup() {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-s-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'package.json'), '{"name":"x"}\n');
  sh('add', '.');
  // made a minute ago, so it is clearly before the session starts (git logs HEAD moves in whole seconds)
  const ago = new Date(Date.now() - 60_000).toISOString();
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: ago, GIT_AUTHOR_DATE: ago } });
  const saved = { s: process.env.TOLLBAR_SESSIONS_DIR, c: process.env.TOLLBAR_CONFIG };
  process.env.TOLLBAR_SESSIONS_DIR = join(parent, 'sessions');
  writeFileSync(join(parent, 'config.yml'), 'ai:\n  provider: none\ncheck_registry: false\n');
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  // The agent writes a file with an XSS and commits it.
  const commitBug = (file: string) => {
    writeFileSync(join(dir, file), 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n');
    sh('add', '.');
    sh('commit', '-q', '-m', `add ${file}`);
  };
  const stop = (session_id?: string) => claudeStop({ cwd: dir, session_id }, { ai: false, gate: 'major' });
  return {
    dir,
    sh,
    commitBug,
    stop,
    done: () => {
      for (const [k, v] of [['TOLLBAR_SESSIONS_DIR', saved.s], ['TOLLBAR_CONFIG', saved.c]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

test('the Stop hook sees what the agent committed during the session', async () => {
  const s = setup();
  try {
    const before = s.sh('rev-parse', 'HEAD');
    sessionStart({ session_id: 'abc', cwd: s.dir });
    assert.equal(repoEntry(loadSession('abc')!, s.sh('rev-parse', '--show-toplevel'))!.reviewedHead, before);
    assert.equal(repoEntry(loadSession('abc')!, s.dir)!.reviewedHead, before, 'any spelling of the root finds the same entry');
    s.commitBug('ui.js');

    // Without a session the tree looks clean: nothing to say (the blind spot this fixes).
    assert.equal((await s.stop()).skipped, 'no hay cambios sin commitear');

    const d = await s.stop('abc');
    assert.equal(d.block, true);
    assert.match(d.reason!, /trabajo de esta sesión/);
    assert.match(d.reason!, /ui\.js:1/);

    // Next turn: already reviewed up to here, so nothing new to look at.
    assert.equal((await s.stop('abc')).block, false);

    // A new commit with another problem: only that one comes back.
    s.commitBug('form.js');
    const next = await s.stop('abc');
    assert.equal(next.block, true);
    assert.match(next.reason!, /form\.js:1/);
    assert.doesNotMatch(next.reason!, /ui\.js/);
  } finally {
    s.done();
  }
});

test('switching to an older branch is not the agent\'s work', async () => {
  const s = setup();
  try {
    // A branch someone made yesterday, with a problem in it.
    s.sh('checkout', '-q', '-b', 'old');
    writeFileSync(join(s.dir, 'legacy.js'), 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n');
    s.sh('add', '.');
    const ago = new Date(Date.now() - 86_400_000).toISOString();
    execFileSync('git', ['commit', '-q', '-m', 'legacy'], { cwd: s.dir, env: { ...process.env, GIT_COMMITTER_DATE: ago, GIT_AUTHOR_DATE: ago } });
    s.sh('checkout', '-q', '-');

    sessionStart({ session_id: 'sw', cwd: s.dir });
    s.sh('checkout', '-q', 'old');
    const d = await s.stop('sw');
    assert.equal(d.block, false);
    // Work the agent then commits on that branch does count.
    s.commitBug('ui.js');
    const next = await s.stop('sw');
    assert.equal(next.block, true);
    assert.match(next.reason!, /ui\.js:1/);
    assert.doesNotMatch(next.reason!, /legacy/);
  } finally {
    s.done();
  }
});

test('each problem is handed back once per session', async () => {
  const s = setup();
  try {
    sessionStart({ session_id: 'once', cwd: s.dir });
    writeFileSync(join(s.dir, 'ui.js'), 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n');
    assert.equal((await s.stop('once')).block, true);
    // The agent explained it was a false alarm and the person moved on: it doesn't block every turn.
    assert.equal((await s.stop('once')).block, false);
    // Without a session (or in another one) it still blocks, as before.
    assert.equal((await s.stop()).block, true);
    assert.equal((await s.stop('other')).block, true);
  } finally {
    s.done();
  }
});

test('without the SessionStart hook, the first Stop takes the start point', async () => {
  const s = setup();
  try {
    assert.equal((await s.stop('late')).block, false);
    s.commitBug('ui.js');
    const d = await s.stop('late');
    assert.equal(d.block, true);
    assert.match(d.reason!, /ui\.js:1/);
  } finally {
    s.done();
  }
});

test('in a folder with many repos, the session start is read from git\'s log of HEAD moves', async () => {
  const s = setup();
  const ws = join(s.dir, '..');
  try {
    sessionStart({ session_id: 'ws', cwd: ws });
    assert.deepEqual(loadSession('ws')!.repos, {}, 'not a repo: only the time is noted');
    s.commitBug('ui.js');
    const d = await claudeStop({ cwd: ws, session_id: 'ws' }, { ai: false, gate: 'major' });
    assert.equal(d.block, true);
    assert.match(d.reason!, /ui\.js:1/);
  } finally {
    s.done();
  }
});

test('headAt: the commit HEAD pointed at when the session began', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-rl-'));
  try {
    mkdirSync(join(dir, '.git', 'logs'), { recursive: true });
    const [z, a, b, c] = ['0', 'a', 'b', 'c'].map((x) => x.repeat(40));
    writeFileSync(
      join(dir, '.git', 'logs', 'HEAD'),
      `${z} ${a} t <t@t> 1000 +0000\tcommit (initial): a\n${a} ${b} T Name <t@t> 2000 -0300\tcommit: b\n${b} ${c} t <t@t> 3000 +0000\tcheckout: moving from main to x\n`,
    );
    assert.equal(headAt(dir, 1_500_000), a);
    assert.equal(headAt(dir, 2_000_000), a, 'a move in the same second as the start counts');
    assert.equal(headAt(dir, 2_500_000), b);
    assert.equal(headAt(dir, 3_500_000), undefined, 'HEAD did not move since');
    assert.equal(headAt(dir, 500_000), undefined, 'the repo was born during the session');
    assert.equal(headAt(dir, Date.now() + 60_000), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hook install adds the SessionStart hook next to Stop', () => {
  const s = setup();
  try {
    installHook(s.dir, { ai: false, local: true });
    installHook(s.dir, { ai: true, local: true });
    const settings = JSON.parse(readFileSync(join(s.dir, '.claude', 'settings.local.json'), 'utf8'));
    const cmds = (event: string) => settings.hooks[event].flatMap((g: any) => g.hooks.map((h: any) => h.command));
    assert.deepEqual(cmds('Stop'), ['tollbar hook claude-stop --ai']);
    assert.deepEqual(cmds('SessionStart'), ['tollbar hook session-start']);
  } finally {
    s.done();
  }
});
