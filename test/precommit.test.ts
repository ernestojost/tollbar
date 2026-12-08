import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review } from '../src/review.ts';
import { hookState, installGitHook, preCommit, uninstallGitHook } from '../src/hook.ts';

// Built at runtime so no real-looking key sits in this file.
const KEY = `sk-ant-${'a1b2c3d4e5'.repeat(3)}`;
const XSS = 'export const f = (el, n) => { el.innerHTML = `<i>${n}</i>`; };\n';

function repo() {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-pc-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  const saved = { c: process.env.TOLLBAR_CONFIG };
  writeFileSync(join(parent, 'config.yml'), 'ai:\n  provider: none\ncheck_registry: false\n');
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  return {
    dir,
    sh,
    done: () => {
      if (saved.c === undefined) delete process.env.TOLLBAR_CONFIG;
      else process.env.TOLLBAR_CONFIG = saved.c;
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

test('--staged reviews what the next commit would record, not the working tree', async () => {
  const r = repo();
  try {
    writeFileSync(join(r.dir, 'key.js'), `export const k = "${KEY}";\n`);
    r.sh('add', 'key.js');
    // Edited after git add: the commit would still record the key, so the review must too.
    writeFileSync(join(r.dir, 'key.js'), 'export const k = process.env.KEY;\n');
    // Not staged: not part of the commit.
    writeFileSync(join(r.dir, 'ui.js'), XSS);
    const res = await review({ cwd: r.dir, staged: true, ai: false });
    assert.equal(res.range.head, 'INDEX');
    assert.deepEqual(res.files.map((f) => f.path), ['key.js']);
    assert.deepEqual(res.findings.map((f) => `${f.rule} ${f.file}:${f.line}`), ['secret key.js:1']);
  } finally {
    r.done();
  }
});

test('the pre-commit hook stops what must never reach the history, and only that', async () => {
  const r = repo();
  try {
    // Something major but not critical: shown, the commit goes ahead.
    writeFileSync(join(r.dir, 'ui.js'), XSS);
    r.sh('add', 'ui.js');
    const xss = await preCommit({ cwd: r.dir, ai: false, gate: 'critical' });
    assert.equal(xss.blocked, false);
    assert.equal(xss.result!.findings[0].rule, 'js-inner-html');

    // A key: stopped.
    writeFileSync(join(r.dir, 'key.js'), `export const k = "${KEY}";\n`);
    r.sh('add', 'key.js');
    const key = await preCommit({ cwd: r.dir, ai: false, gate: 'critical' });
    assert.equal(key.blocked, true);

    // Nothing staged: nothing to say.
    r.sh('reset', '-q');
    assert.equal((await preCommit({ cwd: r.dir, ai: false, gate: 'critical' })).result!.findings.length, 0);
  } finally {
    r.done();
  }
});

test('a merge commit is not reviewed again (each side was, on its own branch)', async () => {
  const r = repo();
  try {
    const main = r.sh('rev-parse', '--abbrev-ref', 'HEAD');
    r.sh('checkout', '-q', '-b', 'feature');
    writeFileSync(join(r.dir, 'key.js'), `export const k = "${KEY}";\n`);
    r.sh('add', '.');
    r.sh('commit', '-q', '--no-verify', '-m', 'feature');
    r.sh('checkout', '-q', main);
    writeFileSync(join(r.dir, 'b.js'), 'export const b = 2;\n');
    r.sh('add', '.');
    r.sh('commit', '-q', '-m', 'main');
    r.sh('merge', '-q', '--no-commit', '--no-ff', 'feature');
    assert.deepEqual(await preCommit({ cwd: r.dir, ai: false, gate: 'critical' }), { blocked: false, skipped: 'merge' });
  } finally {
    r.done();
  }
});

test('hook install --pre-commit writes its own file, next to the pre-push one, and never over someone else\'s', () => {
  const r = repo();
  try {
    installGitHook(r.dir, { ai: false });
    const pc = installGitHook(r.dir, { ai: false, hook: 'pre-commit' });
    const script = readFileSync(pc.path, 'utf8');
    assert.match(script, /^# tollbar pre-commit hook/m);
    assert.match(script, /exec tollbar hook pre-commit "\$@"/);
    assert.match(script, /git commit --no-verify/);
    const h = hookState(r.dir);
    assert.deepEqual([h.prePush.state, h.preCommit.state], ['tollbar', 'tollbar']);

    assert.equal(uninstallGitHook(r.dir, 'pre-commit').removed, true);
    assert.equal(existsSync(pc.path), false);
    assert.equal(hookState(r.dir).prePush.state, 'tollbar', 'the pre-push hook stays');

    writeFileSync(pc.path, '#!/bin/sh\nnpx lint-staged\n');
    assert.throws(() => installGitHook(r.dir, { ai: false, hook: 'pre-commit' }), /tollbar hook pre-commit \|\| exit 1/);
    assert.equal(hookState(r.dir).preCommit.state, 'foreign');
    assert.equal(uninstallGitHook(r.dir, 'pre-commit').removed, false);
    assert.match(readFileSync(pc.path, 'utf8'), /lint-staged/);
  } finally {
    r.done();
  }
});
