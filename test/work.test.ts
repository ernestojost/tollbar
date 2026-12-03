import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, mergeConfig } from '../src/config.ts';
import { claudeAuthSettings } from '../src/llm.ts';
import { installGitHook, parsePushRefs, prePush, pushBase } from '../src/hook.ts';

function tmp(prefix: string): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function repo() {
  const t = tmp('tollbar-w-');
  const dir = join(t.dir, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  const commit = (file: string, body: string) => {
    writeFileSync(join(dir, file), body);
    sh('add', file);
    sh('commit', '-q', '-m', `edit ${file}`);
    return sh('rev-parse', 'HEAD');
  };
  return { dir, sh, commit, done: t.done };
}

const SQLI = '<?php\n$wpdb->query("DELETE FROM t WHERE id = $id");\n';
const ZERO = '0'.repeat(40);

test('personal config: the repo wins, ai merges, lists add up', () => {
  const merged = mergeConfig(
    { ai: { provider: 'claude-cli', model: 'haiku' }, check_registry: false, ignore: ['a/**'], gate: 'minor' },
    { ai: { model: 'sonnet' }, ignore: ['b/**'], gate: 'major' },
  );
  assert.deepEqual(merged.ai, { provider: 'claude-cli', model: 'sonnet' });
  assert.equal(merged.check_registry, false);
  assert.equal(merged.gate, 'major');
  assert.deepEqual(merged.ignore, ['a/**', 'b/**']);
  // Another provider in the repo: the personal model must not leak into it.
  assert.deepEqual(mergeConfig({ ai: { provider: 'claude-cli', model: 'haiku' } }, { ai: { provider: 'ollama', model: 'qwen' } }).ai, { provider: 'ollama', model: 'qwen' });
});

test('personal config file is loaded under the repo file', () => {
  const r = repo();
  const home = tmp('tollbar-home-');
  const saved = process.env.TOLLBAR_CONFIG;
  try {
    const userFile = join(home.dir, 'config.yml');
    writeFileSync(userFile, 'ai:\n  provider: none\ncheck_registry: false\nignore:\n  - "legacy/**"\n');
    writeFileSync(join(r.dir, '.tollbar.yml'), 'gate: critical\n');
    process.env.TOLLBAR_CONFIG = userFile;
    const cfg = loadConfig(r.dir);
    assert.equal(cfg.ai.provider, 'none');
    assert.equal(cfg.checkRegistry, false);
    assert.equal(cfg.gate, 'critical');
    assert.ok(cfg.ignore.includes('legacy/**'));
    assert.equal(cfg.source, `${userFile} + .tollbar.yml`);
  } finally {
    process.env.TOLLBAR_CONFIG = saved;
    r.done();
    home.done();
  }
});

test('company Claude Code settings are passed through, nothing else', () => {
  const d = tmp('tollbar-claude-');
  try {
    assert.equal(claudeAuthSettings(d.dir), undefined);
    writeFileSync(
      join(d.dir, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' }, apiKeyHelper: '~/bin/key.sh', hooks: { Stop: [] }, permissions: { allow: [] } }),
    );
    assert.deepEqual(claudeAuthSettings(d.dir), { env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' }, apiKeyHelper: '~/bin/key.sh' });
    writeFileSync(join(d.dir, 'settings.json'), JSON.stringify({ env: {}, theme: 'dark' }));
    assert.equal(claudeAuthSettings(d.dir), undefined);
    writeFileSync(join(d.dir, 'settings.json'), '{ not json');
    assert.equal(claudeAuthSettings(d.dir), undefined);
  } finally {
    d.done();
  }
});

test('pre-push: reviews only what is about to be pushed and stops serious problems', async () => {
  const r = repo();
  try {
    const pushed = r.commit('ok.php', '<?php\necho "hola";\n');
    r.sh('update-ref', 'refs/remotes/origin/main', pushed);
    const bad = r.commit('del.php', SQLI);

    const [ref] = parsePushRefs(`refs/heads/main ${bad} refs/heads/main ${pushed}\n`);
    assert.equal(ref.localSha, bad);
    assert.equal(pushBase(r.dir, ref), pushed);

    const stop = await prePush(`refs/heads/main ${bad} refs/heads/main ${pushed}\n`, { cwd: r.dir, ai: false, gate: 'major' });
    assert.equal(stop.blocked, true);
    assert.deepEqual(stop.results[0].files.map((f) => f.path), ['del.php']);

    // New branch (remote sha is zeros): compare against the branch it forks from.
    r.sh('checkout', '-q', '-b', 'feature');
    const fine = r.commit('ok.php', '<?php\necho "chau";\n');
    const nb = `refs/heads/feature ${fine} refs/heads/feature ${ZERO}\n`;
    assert.equal(pushBase(r.dir, parsePushRefs(nb)[0]), 'origin/main');
    const pass = await prePush(nb, { cwd: r.dir, ai: false, gate: 'major' });
    assert.equal(pass.blocked, true, 'feature still carries the unpushed SQL injection from main');

    // `git push origin HEAD:main` passes "HEAD" as the local ref: still reviewed, against origin/main.
    const viaHead = await prePush(`HEAD ${bad} refs/heads/main ${ZERO}\n`, { cwd: r.dir, ai: false, gate: 'major', remote: 'origin' });
    assert.equal(viaHead.results.length, 1);
    assert.equal(viaHead.blocked, true);

    // Deleting a remote branch or pushing a tag reviews nothing.
    const none = await prePush(`(delete) ${ZERO} refs/heads/old ${pushed}\nrefs/tags/v1 ${fine} refs/tags/v1 ${ZERO}\n`, { cwd: r.dir, ai: false, gate: 'major' });
    assert.equal(none.results.length, 0);
    assert.equal(none.blocked, false);
  } finally {
    r.done();
  }
});

test('pre-push hook install: writes, updates, never overwrites someone else\'s hook', () => {
  const r = repo();
  try {
    const first = installGitHook(r.dir, { ai: false });
    assert.equal(first.replaced, false);
    assert.match(readFileSync(first.path, 'utf8'), /exec tollbar hook pre-push "\$@"\n/);
    const again = installGitHook(r.dir, { ai: true });
    assert.equal(again.replaced, true);
    assert.match(readFileSync(again.path, 'utf8'), /exec tollbar hook pre-push --ai "\$@"\n/);
    writeFileSync(again.path, '#!/bin/sh\nnpm test\n');
    assert.throws(() => installGitHook(r.dir, { ai: false }), /no es de tollbar|isn't tollbar's/);
    assert.equal(readFileSync(again.path, 'utf8'), '#!/bin/sh\nnpm test\n');
  } finally {
    r.done();
  }
});
