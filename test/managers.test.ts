import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fallbackPushRefs, gitHookState, installGitHook, prePush } from '../src/hook.ts';
import { hookManager, managerCalls, managerSnippet } from '../src/managers.ts';

function repo() {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-mgr-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  const saved = process.env.TOLLBAR_CONFIG;
  writeFileSync(join(parent, 'config.yml'), 'ai:\n  provider: none\ncheck_registry: false\n');
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  const hook = (name: string, text: string) => {
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(dir, '.git', 'hooks', name), text);
  };
  return {
    parent,
    dir,
    sh,
    hook,
    done: () => {
      if (saved === undefined) delete process.env.TOLLBAR_CONFIG;
      else process.env.TOLLBAR_CONFIG = saved;
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

test('hook managers: detection, "already runs tollbar", and the snippet to paste', () => {
  const r = repo();
  try {
    assert.equal(hookManager(r.dir), undefined);

    // lefthook
    writeFileSync(join(r.dir, 'lefthook.yml'), 'pre-push:\n  commands:\n    tollbar:\n      run: tollbar hook pre-push --ai\n      use_stdin: true\n');
    assert.deepEqual(hookManager(r.dir), { manager: 'lefthook', config: 'lefthook.yml' });
    assert.deepEqual(managerCalls(r.dir, hookManager(r.dir)!, 'pre-push'), { ai: true });
    assert.equal(managerCalls(r.dir, hookManager(r.dir)!, 'pre-commit'), undefined);
    r.hook('pre-push', '#!/bin/sh\n# lefthook generated\nlefthook run pre-push "$@"\n');
    const viaLefthook = gitHookState(r.dir, 'pre-push');
    assert.equal(viaLefthook.manual, true);
    assert.equal(viaLefthook.ai, true);
    assert.equal(viaLefthook.via, 'lefthook.yml');
    const lefthookSnippet = managerSnippet(hookManager(r.dir)!, 'pre-commit', false);
    assert.match(lefthookSnippet, /lefthook\.yml/);
    assert.match(lefthookSnippet, /pre-commit:\n {6}commands:\n {8}tollbar:\n {10}run: tollbar hook pre-commit$/);
    assert.match(managerSnippet(hookManager(r.dir)!, 'pre-push', false), /use_stdin: true/, 'pre-push needs the refs git writes on stdin');
    rmSync(join(r.dir, 'lefthook.yml'));

    // pre-commit framework: the remote hook by id, or a local hook by its entry
    writeFileSync(
      join(r.dir, '.pre-commit-config.yaml'),
      'repos:\n  - repo: https://github.com/ernestojost/tollbar\n    rev: v0.3.15\n    hooks:\n      - id: tollbar\n  - repo: local\n    hooks:\n      - id: review\n        name: review\n        entry: tollbar hook pre-push\n        args: [--ai]\n        language: system\n',
    );
    const pc = hookManager(r.dir)!;
    assert.equal(pc.manager, 'pre-commit');
    assert.deepEqual(managerCalls(r.dir, pc, 'pre-commit'), { ai: false });
    assert.deepEqual(managerCalls(r.dir, pc, 'pre-push'), { ai: true });
    const pcSnippet = managerSnippet(pc, 'pre-push', true);
    assert.match(pcSnippet, /- repo: https:\/\/github\.com\/ernestojost\/tollbar\n {6}rev: v\d+\.\d+\.\d+\n {6}hooks:\n {8}- id: tollbar-pre-push\n {10}args: \[--ai\]/);
    assert.match(pcSnippet, /pre-commit install --hook-type pre-push/);
    writeFileSync(join(r.dir, '.pre-commit-config.yaml'), 'repos: [unclosed\n');
    assert.equal(managerCalls(r.dir, pc, 'pre-commit'), undefined, 'a broken config reads as "not there"');
    rmSync(join(r.dir, '.pre-commit-config.yaml'));
    rmSync(join(r.dir, '.git', 'hooks', 'pre-push'));

    // husky: core.hooksPath points at .husky/_, the scripts are .husky/<hook>
    mkdirSync(join(r.dir, '.husky', '_'), { recursive: true });
    writeFileSync(join(r.dir, '.husky', '_', 'pre-commit'), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n');
    r.sh('config', 'core.hooksPath', '.husky/_');
    assert.deepEqual(hookManager(r.dir, '.husky/_'), { manager: 'husky', config: '.husky' });
    assert.throws(
      () => installGitHook(r.dir, { ai: false, hook: 'pre-commit' }),
      (e: Error) => /husky/.test(e.message) && e.message.includes('if command -v tollbar >/dev/null 2>&1; then tollbar hook pre-commit || exit 1; fi'),
    );
    assert.equal(gitHookState(r.dir, 'pre-commit').manual, false);
    writeFileSync(join(r.dir, '.husky', 'pre-commit'), 'npm test\nif command -v tollbar >/dev/null 2>&1; then tollbar hook pre-commit || exit 1; fi\n');
    const viaHusky = gitHookState(r.dir, 'pre-commit');
    assert.equal(viaHusky.via, '.husky/pre-commit');
    assert.equal(viaHusky.ai, false);
  } finally {
    r.done();
  }
});

test('pre-push without refs on stdin: the pre-commit framework variables, or the current branch', async () => {
  const r = repo();
  try {
    const remote = join(r.parent, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    r.sh('remote', 'add', 'origin', remote);
    r.sh('push', '-q', '-u', 'origin', 'main');
    const pushed = r.sh('rev-parse', 'HEAD');
    writeFileSync(join(r.dir, 'a.js'), `export const a = 1;\nexport const key = "${'sk-ant-api03-' + 'x1y2z3'.repeat(8)}";\n`);
    r.sh('commit', '-q', '-am', 'oops');
    const head = r.sh('rev-parse', 'HEAD');

    assert.deepEqual(
      fallbackPushRefs(r.dir, { PRE_COMMIT_FROM_REF: pushed, PRE_COMMIT_TO_REF: head, PRE_COMMIT_LOCAL_BRANCH: 'refs/heads/main', PRE_COMMIT_REMOTE_BRANCH: 'refs/heads/main' }),
      [{ localRef: 'refs/heads/main', localSha: head, remoteRef: 'refs/heads/main', remoteSha: pushed }],
    );
    assert.deepEqual(fallbackPushRefs(r.dir, {}), [{ localRef: 'refs/heads/main', localSha: head, remoteRef: 'refs/heads/main', remoteSha: '0'.repeat(40) }]);

    // Nothing on stdin (lefthook without use_stdin, say): the branch is still reviewed against its upstream.
    const { blocked, results } = await prePush('', { cwd: r.dir, ai: false, gate: 'major' });
    assert.equal(blocked, true);
    assert.equal(results.length, 1);
    assert.equal(results[0].range.base, pushed, 'against the upstream branch');
    assert.ok(results[0].findings.some((f) => f.rule === 'secret'));
  } finally {
    r.done();
  }
});
