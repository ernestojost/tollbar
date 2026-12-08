import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review } from '../src/review.ts';
import { agentsBlock, agentsState, installAgents, uninstallAgents } from '../src/hook.ts';
import { answersFromFlags, apply, detect, plan, renderPlan } from '../src/setup.ts';

// Built at runtime so no real-looking key sits in this file.
const KEY = `sk-ant-${'a1b2c3d4e5'.repeat(3)}`;
const probe = { claude: () => '2.0.0', ollama: async () => undefined };

function repo() {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-ag-'));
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

test('the AGENTS.md block: added next to what is there, updated in place, removed leaving the rest as it was', () => {
  const r = repo();
  try {
    const path = join(r.dir, 'AGENTS.md');
    const mine = '# Project notes\r\n\r\nUse pnpm.\r\n';
    writeFileSync(path, mine);
    assert.deepEqual([agentsState(r.dir).exists, agentsState(r.dir).state], [true, 'none']);

    const first = installAgents(r.dir, { ai: false });
    assert.deepEqual([first.created, first.replaced, first.excluded], [false, false, false]);
    const text = readFileSync(path, 'utf8');
    assert.ok(text.startsWith(mine.trimEnd() + '\r\n\r\n<!-- tollbar:start'), 'appended after the existing content');
    assert.doesNotMatch(text.replace(/\r\n/g, ''), /\n/, 'keeps the CRLF line endings of the file');
    assert.match(text, /tollbar review --gate major --no-ai/);
    assert.match(text, /--since <the commit you started from>/);
    assert.match(text, /never run `tollbar ignore` yourself/);
    assert.deepEqual([agentsState(r.dir).state, agentsState(r.dir).ai], ['tollbar', false]);

    // Again with --ai: the same block is replaced, not added twice.
    assert.equal(installAgents(r.dir, { ai: true }).replaced, true);
    const twice = readFileSync(path, 'utf8');
    assert.equal(twice.split('<!-- tollbar:start').length, 2);
    assert.match(twice, /tollbar review --gate major\r\n/);
    assert.equal(agentsState(r.dir).ai, true);

    // Out again: the file is exactly what it was.
    assert.deepEqual(uninstallAgents(r.dir), { path, removed: true, deleted: false });
    assert.equal(readFileSync(path, 'utf8'), mine);
    assert.equal(uninstallAgents(r.dir).removed, false);

    // No AGENTS.md yet: created with only the block, and deleted when the block goes.
    rmSync(path);
    assert.equal(installAgents(r.dir, { ai: false }).created, true);
    assert.equal(readFileSync(path, 'utf8'), agentsBlock(false) + '\n');
    assert.deepEqual(uninstallAgents(r.dir), { path, removed: true, deleted: true });
    assert.equal(existsSync(path), false);

    // Another file, for agents that read their own (CLAUDE.md, GEMINI.md).
    installAgents(r.dir, { ai: false, file: join(r.dir, 'GEMINI.md') });
    assert.equal(agentsState(r.dir, 'GEMINI.md').state, 'tollbar');
    assert.equal(agentsState(r.dir).exists, false);
  } finally {
    r.done();
  }
});

test('--local: a new AGENTS.md stays out of git, a tracked one is never changed', () => {
  const r = repo();
  try {
    const res = installAgents(r.dir, { ai: false, local: true });
    assert.equal(res.excluded, true);
    assert.equal(r.sh('status', '--porcelain'), '', 'nothing added to the repo');
    assert.equal(agentsState(r.dir).ignored, true);
    uninstallAgents(r.dir);

    writeFileSync(join(r.dir, 'AGENTS.md'), '# Team rules\n');
    r.sh('add', 'AGENTS.md', '-f');
    r.sh('commit', '-q', '-m', 'agents');
    assert.equal(agentsState(r.dir).tracked, true);
    assert.throws(() => installAgents(r.dir, { ai: false, local: true }), /git tracks AGENTS\.md|git sigue AGENTS\.md/);
    assert.equal(readFileSync(join(r.dir, 'AGENTS.md'), 'utf8'), '# Team rules\n');
  } finally {
    r.done();
  }
});

test('setup: suggests the block where agents already read an AGENTS.md, and leaves a tracked one alone at work', async () => {
  const r = repo();
  try {
    // No AGENTS.md: off unless asked for.
    let det = await detect(r.dir, probe);
    assert.equal(answersFromFlags({ profile: 'personal' }, det).agents, 'off');
    const asked = plan(answersFromFlags({ profile: 'personal', hooks: 'agents' }, det), det);
    assert.deepEqual(asked.actions.map((x) => `${x.kind} ${x.op}`), ['agents install']);
    assert.match(renderPlan(asked), /AGENTS\.md/);
    assert.equal(apply(asked).failed, false);
    assert.equal(agentsState(r.dir).state, 'tollbar');
    uninstallAgents(r.dir);

    // The repo has an AGENTS.md: a fresh personal setup suggests the block.
    writeFileSync(join(r.dir, 'AGENTS.md'), '# Team rules\n');
    r.sh('add', 'AGENTS.md');
    r.sh('commit', '-q', '-m', 'agents');
    det = await detect(r.dir, probe);
    const a = answersFromFlags({ profile: 'personal' }, det);
    assert.equal(a.agents, 'rules');
    assert.equal(plan(a, det).configText.includes('agents: rules'), true);

    // At work it is never changed: a note says how to do it by hand.
    const work = plan(answersFromFlags({ profile: 'work', hooks: 'agents' }, det), det);
    assert.equal(work.actions.some((x) => x.kind === 'agents'), false);
    assert.match(work.notes.join('\n'), /--agents --print/);
  } finally {
    r.done();
  }
});

test('--since reviews every commit after the given one plus what is not committed yet', async () => {
  const r = repo();
  try {
    const start = r.sh('rev-parse', 'HEAD');
    writeFileSync(join(r.dir, 'key.js'), `export const k = "${KEY}";\n`);
    r.sh('add', '.');
    r.sh('commit', '-q', '-m', 'one');
    writeFileSync(join(r.dir, 'b.js'), 'export const b = 2;\n');
    r.sh('add', '.');
    r.sh('commit', '-q', '-m', 'two');
    writeFileSync(join(r.dir, 'c.js'), 'export const c = 3;\n');
    const res = await review({ cwd: r.dir, since: start, ai: false });
    assert.deepEqual(res.files.map((f) => f.path).sort(), ['b.js', 'c.js', 'key.js']);
    assert.ok(res.findings.some((f) => f.rule === 'secret' && f.file === 'key.js'));
    // Without it, the default only sees what is uncommitted.
    const plain = await review({ cwd: r.dir, ai: false });
    assert.deepEqual(plain.files.map((f) => f.path), ['c.js']);
  } finally {
    r.done();
  }
});
