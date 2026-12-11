import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidateRoots, fileIsMine, pathKey, scanTranscript } from '../src/attribution.ts';
import { acquireStopLock, loadSession } from '../src/session.ts';
import { claudeStop } from '../src/hook.ts';
import { normalizeStop } from '../src/stopinput.ts';

// Transcript lines, shaped like Claude Code's (only the fields tollbar reads).
const iso = (ms: number) => new Date(ms).toISOString();
const use = (id: string, name: string, input: Record<string, unknown>, at: number, cwd?: string) =>
  JSON.stringify({ type: 'assistant', timestamp: iso(at), cwd, sessionId: 's', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, at: number, error = false) =>
  JSON.stringify({ type: 'user', timestamp: iso(at), sessionId: 's', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...(error ? { is_error: true } : {}) }] } });
const typed = (text: string, at: number) => JSON.stringify({ type: 'user', timestamp: iso(at), message: { role: 'user', content: text } });
const XSS = 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n';

function tmp(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function gitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'package.json'), '{"name":"x"}\n');
  sh('add', '-A');
  sh('commit', '-qm', 'base');
  return sh;
}

/** Sessions and config kept out of the real home folder; restored afterwards. */
function isolate(parent: string) {
  const keys = ['TOLLBAR_SESSIONS_DIR', 'TOLLBAR_CONFIG', 'TOLLBAR_STOP_SCOPE'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.TOLLBAR_SESSIONS_DIR = join(parent, 'sessions');
  writeFileSync(join(parent, 'config.yml'), 'ai:\n  provider: none\ncheck_registry: false\n');
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  delete process.env.TOLLBAR_STOP_SCOPE;
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

test('pathKey: one spelling for every way a path comes in', () => {
  assert.equal(pathKey('C:\\Users\\Me\\Repo', undefined, 'win32'), 'c:/users/me/repo');
  assert.equal(pathKey('c:/users/me/repo/', undefined, 'win32'), 'c:/users/me/repo');
  assert.equal(pathKey('/c/Users/Me/Repo', undefined, 'win32'), 'c:/users/me/repo');
  assert.equal(pathKey('src\\..\\lib\\a.ts', 'C:\\R', 'win32'), 'c:/r/lib/a.ts');
  assert.equal(pathKey('/Home/Me/Repo/', undefined, 'linux'), '/Home/Me/Repo');
  assert.equal(pathKey('a/b', '/home/me', 'linux'), '/home/me/a/b');
  assert.equal(pathKey('/Users/Me/Repo', undefined, 'darwin'), '/users/me/repo');
});

test('scanTranscript: edits that worked, command windows, and nothing else', () => {
  const dir = tmp('tollbar-at-');
  try {
    const p = join(dir, 's.jsonl');
    const t0 = Date.parse('2026-12-11T10:00:00Z');
    writeFileSync(
      p,
      [
        typed('fix the login', t0),
        use('w1', 'Write', { file_path: join(dir, 'a.js'), content: 'x' }, t0 + 1000),
        result('w1', t0 + 1100),
        use('w2', 'Edit', { file_path: join(dir, 'b.js'), old_string: 'a', new_string: 'b' }, t0 + 2000),
        result('w2', t0 + 2100, true), // failed: another session changed the file
        use('w3', 'Edit', { file_path: 'rel.js' }, t0 + 2500, dir), // relative: resolved against the line's cwd
        result('w3', t0 + 2600),
        use('w4', 'Write', { file_path: join(dir, 'never.js') }, t0 + 2700), // no result: doesn't count
        use('b1', 'Bash', { command: 'npm run fmt' }, t0 + 3000),
        result('b1', t0 + 5000),
        use('m1', 'mcp__files__write', { path: 'x' }, t0 + 6000),
        result('m1', t0 + 6500),
        use('r1', 'Read', { file_path: join(dir, 'read.js') }, t0 + 7000),
        result('r1', t0 + 7100),
        // a copy of a tool call without a time (Claude Code logs these too): ignored
        JSON.stringify({ type: 'api-request-blob', message: { content: [{ type: 'tool_use', id: 'z', name: 'Write', input: { file_path: join(dir, 'ghost.js') } }] } }),
        use('b2', 'PowerShell', { command: 'long build' }, t0 + 8000), // still running at the stop
      ].join('\n') + '\n',
    );
    const now = t0 + 9000;
    const scan = scanTranscript(p, undefined, { now });
    assert.equal(scan.ok, true);
    assert.deepEqual([...scan.explicit].sort(), [pathKey(join(dir, 'a.js')), pathKey(join(dir, 'rel.js'))].sort());
    assert.deepEqual(
      scan.windows.map((w) => [w.from - t0, w.to - t0]),
      [
        [3000, 5000],
        [6000, 6500],
        [8000, 9000],
      ],
    );
    assert.equal(scan.horizon, undefined, 'read from the start');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanTranscript: not a Claude Code transcript means no attribution', () => {
  const dir = tmp('tollbar-at-');
  try {
    const a = join(dir, 'other.jsonl');
    writeFileSync(a, '{"role":"user","text":"hi"}\n{"event":"tool","name":"edit"}\n');
    assert.equal(scanTranscript(a, undefined).ok, false);
    const b = join(dir, 'text.jsonl');
    writeFileSync(b, 'not json at all\n');
    assert.equal(scanTranscript(b, undefined).ok, false);
    assert.equal(scanTranscript(join(dir, 'missing.jsonl'), undefined).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanTranscript: later stops read only what was added; subagents count', () => {
  const dir = tmp('tollbar-at-');
  try {
    const p = join(dir, 'sess.jsonl');
    const t0 = Date.parse('2026-12-11T10:00:00Z');
    writeFileSync(p, [use('w1', 'Write', { file_path: join(dir, 'a.js') }, t0), result('w1', t0 + 100)].join('\n') + '\n');
    const first = scanTranscript(p, undefined, { now: t0 + 1000 });
    assert.equal(first.explicit.size, 1);

    appendFileSync(p, [use('w2', 'Write', { file_path: join(dir, 'b.js') }, t0 + 2000), result('w2', t0 + 2100)].join('\n') + '\n');
    const subs = join(dir, 'sess', 'subagents');
    mkdirSync(subs, { recursive: true });
    writeFileSync(join(subs, 'agent-1.jsonl'), [use('s1', 'Edit', { file_path: join(dir, 'c.js') }, t0 + 2200), result('s1', t0 + 2300)].join('\n') + '\n');
    const second = scanTranscript(p, first.next, { now: t0 + 3000 });
    assert.deepEqual([...second.explicit].sort(), [pathKey(join(dir, 'b.js')), pathKey(join(dir, 'c.js'))].sort(), 'only what is new, subagent included');
    assert.ok(second.next.subs['agent-1.jsonl'] > 0);

    // Nothing new: nothing read again.
    const third = scanTranscript(p, second.next, { now: t0 + 4000 });
    assert.equal(third.explicit.size, 0);

    // A transcript that got shorter (rewritten): read again from the end.
    writeFileSync(p, [use('w9', 'Write', { file_path: join(dir, 'z.js') }, t0 + 5000), result('w9', t0 + 5100)].join('\n') + '\n');
    const again = scanTranscript(p, { ...third.next, offset: 10_000_000 }, { now: t0 + 6000 });
    assert.deepEqual([...again.explicit], [pathKey(join(dir, 'z.js'))]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanTranscript: a capped first reading marks what came before as unknown', () => {
  const dir = tmp('tollbar-at-');
  try {
    const p = join(dir, 's.jsonl');
    const now = Date.now();
    const lines: string[] = [];
    for (let i = 0; i < 200; i++) lines.push(use(`b${i}`, 'Bash', { command: `echo ${'x'.repeat(200)}` }, now - 100_000 + i * 10), result(`b${i}`, now - 100_000 + i * 10 + 5));
    writeFileSync(p, lines.join('\n') + '\n');
    const scan = scanTranscript(p, undefined, { maxBytes: 4000, now });
    assert.equal(scan.ok, true);
    assert.ok(scan.horizon && scan.horizon > now - 100_000, 'the oldest time read');
    const old = join(dir, 'old.js');
    writeFileSync(old, 'x');
    const t = new Date(now - 3_600_000);
    utimesSync(old, t, t);
    // ctime moves with utimes on some systems: only the "before the horizon" case is checked when it stays old.
    const verdict = fileIsMine(old, scan, new Set(), { rootKey: pathKey(dir), mode: 'single' });
    assert.ok(verdict === 'unknown' || verdict === 'other');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fileIsMine: written, changed during a command, deleted, or not ours', () => {
  const dir = tmp('tollbar-at-');
  try {
    const now = Date.now();
    const scan = scanTranscript(join(dir, 'none.jsonl'), undefined); // empty shell to fill by hand
    scan.ok = true;
    scan.explicit.add(pathKey(join(dir, 'written.js')));
    scan.windows.push({ from: now - 3_600_000, to: now - 3_590_000 });
    const rootKey = pathKey(dir);
    const ctx = { rootKey, mode: 'single' as const };

    assert.equal(fileIsMine(join(dir, 'written.js'), scan, new Set(), ctx), 'mine');
    assert.equal(fileIsMine(join(dir, 'remembered.js'), scan, new Set([pathKey(join(dir, 'remembered.js'))]), ctx), 'mine');

    const during = join(dir, 'during.js');
    writeFileSync(during, 'x');
    const inWindow = new Date(now - 3_595_000);
    utimesSync(during, inWindow, inWindow);
    assert.equal(fileIsMine(during, scan, new Set(), ctx), 'mine', 'mtime inside the command window');

    const other = join(dir, 'other.js');
    writeFileSync(other, 'x');
    const before = new Date(now - 7_200_000);
    utimesSync(other, before, before);
    assert.equal(fileIsMine(other, scan, new Set(), ctx), 'other');

    // Deleted while a command ran: the folder it was in changed then.
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'gone.js'), 'x');
    unlinkSync(join(sub, 'gone.js'));
    scan.windows.push({ from: Date.now() - 5000, to: Date.now() + 5000 });
    assert.equal(fileIsMine(join(sub, 'gone.js'), scan, new Set(), ctx), 'mine');

    // In a folder of repos, a window only counts for the repos it worked in or named.
    const ws = { rootKey, mode: 'workspace' as const };
    assert.equal(fileIsMine(join(sub, 'gone.js'), scan, new Set(), ws), 'other');
    scan.windows.at(-1)!.roots = [rootKey];
    assert.equal(fileIsMine(join(sub, 'gone.js'), scan, new Set(), ws), 'mine');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('candidateRoots: only repos the session wrote in, worked in, or named', () => {
  const dir = tmp('tollbar-at-');
  try {
    const ws = join(dir, 'ws');
    const [a, b, c, d] = ['appA', 'appB', 'games/appC', 'appD'].map((n) => join(ws, n));
    const p = join(dir, 's.jsonl');
    const t0 = Date.parse('2026-12-11T10:00:00Z');
    writeFileSync(
      p,
      [
        use('w1', 'Write', { file_path: join(a, 'x.js') }, t0, ws),
        result('w1', t0 + 10),
        use('b1', 'Bash', { command: 'cd games/appC && npm test' }, t0 + 20, ws), // relative to the cwd
        result('b1', t0 + 30),
        use('b2', 'Bash', { command: `sed -i s/a/b/ "${d.replace(/\\/g, '/')}/y.js"` }, t0 + 40, ws), // absolute
        result('b2', t0 + 50),
        use('b3', 'Bash', { command: 'git status' }, t0 + 60, ws), // names no repo: attributes nothing
        result('b3', t0 + 70),
        use('b4', 'Bash', { command: 'npm run lint' }, t0 + 80, b), // its cwd is inside appB
        result('b4', t0 + 90),
      ].join('\n') + '\n',
    );
    const scan = scanTranscript(p, undefined, { repos: [a, b, c, d], now: t0 + 100 });
    assert.deepEqual(
      scan.windows.map((w) => w.roots),
      [[pathKey(c)], [pathKey(d)], [], [pathKey(b)]],
    );
    assert.deepEqual(candidateRoots([a, b, c, d, join(ws, 'appE')], scan, new Set()), [a, b, c, d]);
    assert.deepEqual(candidateRoots([join(ws, 'appE')], scan, new Set([pathKey(join(ws, 'appE', 'k.js'))])), [join(ws, 'appE')], 'remembered from an earlier stop');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stop hook in a folder of repos: another session\'s repo is left alone', async () => {
  const parent = tmp('tollbar-at-');
  const restore = isolate(parent);
  try {
    const ws = join(parent, 'ws');
    const mine = join(ws, 'mine');
    const theirs = join(ws, 'theirs');
    gitRepo(mine);
    gitRepo(theirs);
    writeFileSync(join(mine, 'ui.js'), XSS);
    writeFileSync(join(theirs, 'Article.js'), XSS); // another session is editing this one right now
    const p = join(parent, 'session.jsonl');
    const now = Date.now();
    writeFileSync(p, [typed('add the greeting', now - 5000), use('w1', 'Write', { file_path: join(mine, 'ui.js') }, now - 4000, ws), result('w1', now - 3900)].join('\n') + '\n');

    const d = await claudeStop({ cwd: ws, session_id: 'ws1', transcript_path: p }, { ai: false, gate: 'major' });
    assert.equal(d.block, true);
    assert.match(d.reason!, /ui\.js:1/);
    assert.doesNotMatch(d.reason!, /Article|theirs/);
    assert.ok(loadSession('ws1')!.touched!.includes(pathKey(join(mine, 'ui.js'))), 'remembered for later stops');

    // Without a transcript (or with stop_scope: all) it falls back to "changed in the last hour": both repos.
    process.env.TOLLBAR_STOP_SCOPE = 'all';
    const all = await claudeStop({ cwd: ws, session_id: 'ws2', transcript_path: p }, { ai: false, gate: 'major' });
    assert.match(all.reason!, /Article\.js/);
  } finally {
    restore();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('Stop hook in one repo: only the files this session changed are reviewed', async () => {
  const parent = tmp('tollbar-at-');
  const restore = isolate(parent);
  try {
    const dir = join(parent, 'r');
    gitRepo(dir);
    writeFileSync(join(dir, 'theirs.js'), XSS); // a second session, or the person editing by hand
    const old = new Date(Date.now() - 600_000);
    utimesSync(join(dir, 'theirs.js'), old, old);
    const p = join(parent, 'session.jsonl');
    const now = Date.now();
    writeFileSync(p, [typed('add a test', now - 9000), use('b1', 'Bash', { command: 'echo hi' }, now - 8000, dir), result('b1', now - 7900)].join('\n') + '\n');

    const none = await claudeStop({ cwd: dir, session_id: 'one', transcript_path: p }, { ai: false, gate: 'major' });
    assert.equal(none.block, false);
    assert.equal(none.skipped, 'ningún cambio es de esta sesión');

    // The agent now writes a file with a problem: only that one comes back.
    writeFileSync(join(dir, 'mine.js'), XSS);
    appendFileSync(p, [use('w1', 'Write', { file_path: join(dir, 'mine.js') }, Date.now() - 1000, dir), result('w1', Date.now() - 900)].join('\n') + '\n');
    const d = await claudeStop({ cwd: dir, session_id: 'one', transcript_path: p }, { ai: false, gate: 'major' });
    assert.equal(d.block, true);
    assert.match(d.reason!, /mine\.js:1/);
    assert.doesNotMatch(d.reason!, /theirs/);
    assert.match(d.reason!, /los archivos que cambió esta sesión/);
    assert.deepEqual(d.result!.scoped, { kept: 1, left: 1 });
  } finally {
    restore();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('two hooks for the same stop: one review, the other stays quiet', async () => {
  const parent = tmp('tollbar-at-');
  const restore = isolate(parent);
  try {
    const dir = join(parent, 'r');
    gitRepo(dir);
    writeFileSync(join(dir, 'ui.js'), XSS);
    const input = { cwd: dir, session_id: 'dup', last_assistant_message: 'Done.' };
    const [a, b] = await Promise.all([claudeStop(input, { ai: false, gate: 'major' }), claudeStop(input, { ai: false, gate: 'major' })]);
    assert.deepEqual([a.block, b.block].sort(), [false, true]);
    assert.ok([a.skipped, b.skipped].includes('otra revisión de este mismo Stop en curso'));

    // The second one arriving after the first finished: same stop, skipped.
    writeFileSync(join(dir, 'form.js'), XSS);
    const late = await claudeStop(input, { ai: false, gate: 'major' });
    assert.equal(late.skipped, 'este Stop ya se revisó');
    // The next turn (another final message) is reviewed.
    const next = await claudeStop({ ...input, last_assistant_message: 'Fixed it.' }, { ai: false, gate: 'major' });
    assert.equal(next.block, true);
    assert.match(next.reason!, /form\.js:1/);
  } finally {
    restore();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('acquireStopLock: held, dead holder, too old', () => {
  const parent = tmp('tollbar-at-');
  const restore = isolate(parent);
  try {
    const first = acquireStopLock('lk')!;
    assert.ok(first);
    assert.equal(acquireStopLock('lk'), undefined, 'held by a live process');
    first.release();
    const again = acquireStopLock('lk');
    assert.ok(again, 'free after release');
    again!.release();

    mkdirSync(join(parent, 'sessions'), { recursive: true });
    writeFileSync(join(parent, 'sessions', 'dead.lock'), `999999 ${Date.now()}`);
    assert.ok(acquireStopLock('dead'), 'a dead holder is taken over');
    writeFileSync(join(parent, 'sessions', 'old.lock'), `${process.pid} ${Date.now() - 400_000}`);
    assert.ok(acquireStopLock('old'), 'older than the hook timeout');
  } finally {
    restore();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('normalizeStop: Claude Code, Codex and Cursor say the same things differently', () => {
  const env = {} as NodeJS.ProcessEnv;
  const claude = normalizeStop({ session_id: 's1', cwd: '/r', stop_hook_active: false, transcript_path: '/t.jsonl' }, env);
  assert.deepEqual([claude.agent, claude.sessionId, claude.cwd, claude.loop, claude.status], ['claude', 's1', '/r', false, 'completed']);
  const codex = normalizeStop({ session_id: 's2', turn_id: 't', cwd: '/r', stop_hook_active: true }, env);
  assert.deepEqual([codex.agent, codex.loop], ['codex', true]);
  const cursor = normalizeStop({ conversation_id: 'c1', workspace_roots: ['/w'], status: 'completed', loop_count: 0, cursor_version: '2.0' }, env);
  assert.deepEqual([cursor.agent, cursor.sessionId, cursor.cwd, cursor.loop], ['cursor', 'c1', '/w', false]);
  assert.equal(normalizeStop({ conversation_id: 'c1', loop_count: 1 }, env).loop, true, 'a follow-up already sent');
  assert.equal(normalizeStop({ conversation_id: 'c1', status: 'aborted' }, env).status, 'aborted');
  assert.equal(normalizeStop({ conversation_id: 'c1' }, { CURSOR_PROJECT_DIR: '/p' } as NodeJS.ProcessEnv).cwd, '/p');
  const bare = normalizeStop({ transcript_path: '/t.jsonl' }, env);
  assert.equal(bare.agent, 'unknown');
  assert.match(bare.sessionId!, /^x-[0-9a-f]{30}$/, 'made from the transcript path');
  assert.equal(normalizeStop({}, env).sessionId, undefined, 'nothing to identify it');
});

test('Cursor: a stop that was aborted is not reviewed, and the agent is not sent back forever', async () => {
  const parent = tmp('tollbar-at-');
  const restore = isolate(parent);
  try {
    const dir = join(parent, 'r');
    gitRepo(dir);
    writeFileSync(join(dir, 'ui0.js'), XSS);
    const base = { conversation_id: 'cur1', workspace_roots: [dir], cursor_version: '2.0', loop_count: 0 };
    assert.equal((await claudeStop({ ...base, status: 'aborted' }, { ai: false, gate: 'major' })).skipped, 'status: aborted');
    for (let i = 1; i <= 3; i++) {
      const d = await claudeStop({ ...base, status: 'completed', generation_id: `g${i}` }, { ai: false, gate: 'major' });
      assert.equal(d.block, true, `round ${i}`);
      writeFileSync(join(dir, `ui${i}.js`), XSS); // a new problem each time
    }
    const fourth = await claudeStop({ ...base, status: 'completed', generation_id: 'g4' }, { ai: false, gate: 'major' });
    assert.equal(fourth.block, false);
    assert.match(fourth.notice!, /3 veces seguidas/);
  } finally {
    restore();
    rmSync(parent, { recursive: true, force: true });
  }
});
