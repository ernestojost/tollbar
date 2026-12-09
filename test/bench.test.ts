import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { review } from '../src/review.ts';
import { commitAll, copyTree } from '../src/demo.ts';

// tools/ is plain JS with no types: imported through a computed path so TypeScript leaves it alone.
const lib = await import(new URL('../tools/bench-lib.mjs', import.meta.url).href);
const { aggregate, casesHash, compare, loadCases, renderMarkdown, resolvePlanted, scoreRun, GROUPS } = lib;

const ROOT = join(import.meta.dirname, '..');
const CASES = join(ROOT, 'bench', 'cases');

const P = { file: 'src/cache.js', line: 20, needs: 'def', set: 'dev', about: 'second|\\bms\\b' };
const f = (over: Record<string, unknown> = {}) => ({ file: 'src/cache.js', line: 20, severity: 'major', title: 'TTL passed in ms, helper takes seconds', explanation: '', fix: '', source: 'ai', ...over });

test('score: a finding within 3 lines that matches "about" is a hit; 4 lines away is an extra', () => {
  const s = scoreRun([P], [f({ line: 23 })]);
  assert.equal(s.planted[0].status, 'caught');
  assert.equal(s.planted[0].by, 'ai');
  assert.equal(s.extras.length, 0);
  const far = scoreRun([P], [f({ line: 24 })]);
  assert.equal(far.planted[0].status, 'missed');
  assert.equal(far.extras.length, 1);
  const otherFile = scoreRun([P], [f({ file: 'src/other.js' })]);
  assert.equal(otherFile.planted[0].status, 'missed');
});

test('score: right place, other reason is "near", neither hit nor false alarm', () => {
  const s = scoreRun([P], [f({ title: 'Variable name could be clearer', explanation: 'rename it' })]);
  assert.equal(s.planted[0].status, 'near');
  assert.equal(s.extras.length, 0);
  assert.equal(s.near.length, 1);
});

test('score: two findings on one planted bug count once', () => {
  const s = scoreRun([P], [f(), f({ line: 21, title: 'Cache lasts 1000 times longer: seconds expected' })]);
  assert.equal(s.planted.length, 1);
  assert.equal(s.planted[0].status, 'caught');
  assert.equal(s.extras.length, 0);
});

test('score: a rule hit wins over an AI hit for "by"', () => {
  const s = scoreRun([{ ...P, about: undefined }], [f(), f({ source: 'rule', rule: 'x', title: 'rule says so' })]);
  assert.equal(s.planted[0].by, 'rule');
});

test('score: dropped by the verifier on a planted bug is "killed"; on nothing planted is "removed"', () => {
  const s = scoreRun([P], [], [{ stage: 'verify', ...f() }, { stage: 'verify', ...f({ line: 80 }) }, { stage: 'rule', ...f({ line: 90 }) }]);
  assert.equal(s.planted[0].status, 'killed');
  assert.equal(s.killed, 1);
  assert.equal(s.removed, 1);
  // a hit that the verifier also dropped a copy of is a hit, not killed
  const both = scoreRun([P], [f()], [{ stage: 'verify', ...f() }]);
  assert.equal(both.planted[0].status, 'caught');
  assert.equal(both.killed, 0);
});

test('score: dropped at validation on a planted bug is "invalid"', () => {
  const s = scoreRun([P], [], [{ stage: 'invalid', ...f({ line: 22 }) }]);
  assert.equal(s.planted[0].status, 'invalid');
  assert.equal(s.removed, 0);
});

/** A results file: 2 bug cases (def, diff), 1 clean, 1 clean twin, 3 runs. */
function fixture(over: Record<string, unknown> = {}) {
  const hitDef = f();
  const hitDiff = f({ file: 'a.js', line: 5, title: 'off by one in the loop' });
  const planted = {
    'js-ttl': [P],
    'js-loop': [{ file: 'a.js', line: 5, needs: 'diff', set: 'holdout', about: 'off by one|<=' }],
    'js-clean': [],
    'js-ttl-ok': [],
  };
  const cr = (c: string, run: number, findings: unknown[], extra: { error?: string } = {}) => ({ case: c, run, ms: 1000 * run, aiStatus: 'ran', stages: { review: { calls: 1, inputTokens: 1000, outputTokens: 100 }, verify: { calls: 1, inputTokens: 500, outputTokens: 50 }, request: { calls: 0, inputTokens: 0, outputTokens: 0 } }, usd: 0.01, findings, dropped: [], ...extra });
  return {
    schema: 1,
    label: 'base',
    date: '2026-12-09',
    tollbar: '0.3.17',
    commit: 'abc1234',
    casesHash: 'h1',
    provider: 'claude-cli',
    model: 'sonnet',
    models: ['claude-sonnet-5-5'],
    runs: 3,
    command: 'npm run bench -- --runs 3',
    cases: {
      'js-ttl': { set: 'dev', clean: false, twin: 'js-ttl-ok' },
      'js-loop': { set: 'holdout', clean: false },
      'js-clean': { set: 'dev', clean: true },
      'js-ttl-ok': { set: 'dev', clean: true, twin: 'js-ttl' },
    },
    planted,
    rules: {},
    caseRuns: [
      cr('js-ttl', 1, [hitDef]),
      cr('js-ttl', 2, [hitDef]),
      cr('js-ttl', 3, []),
      cr('js-loop', 1, []),
      cr('js-loop', 2, [hitDiff]),
      cr('js-loop', 3, []),
      cr('js-clean', 1, []),
      cr('js-clean', 2, [f({ file: 'b.js', line: 3, severity: 'minor', title: 'nit' })]),
      cr('js-clean', 3, []),
      cr('js-ttl-ok', 1, [f({ file: 'src/cache.js', line: 20, severity: 'major', title: 'TTL in ms' })]),
      cr('js-ttl-ok', 2, []),
      cr('js-ttl-ok', 3, []),
    ],
    errors: [],
    ...over,
  };
}

test('score: any finding on a clean case is a false alarm; major or worse is blocking', () => {
  const a = aggregate(fixture());
  assert.equal(a.clean.reviews, 6);
  assert.equal(a.clean.falseAlarms, 2);
  assert.equal(a.clean.withAny, 2);
  assert.equal(a.clean.blocked, 1);
});

test('aggregate: hits over trials per group, majority and per-run range over 3 runs', () => {
  const a = aggregate(fixture());
  assert.deepEqual([a.groups.def.hits, a.groups.def.trials, a.groups.def.most, a.groups.def.planted], [2, 3, 1, 1]);
  assert.deepEqual([a.groups.diff.hits, a.groups.diff.trials, a.groups.diff.most], [1, 3, 0]);
  assert.deepEqual(a.groups.def.perRun, [1, 1, 0]);
  assert.deepEqual(a.groups.diff.perRun, [0, 1, 0]);
  assert.equal(a.cost.review.calls + a.cost.verify.calls, 24);
  assert.equal(a.cost.medianMs, 2000);
});

test('aggregate: twins are counted apart from ordinary clean cases', () => {
  const a = aggregate(fixture());
  assert.equal(a.clean.twins.reviews, 3);
  assert.equal(a.clean.twins.falseAlarms, 1);
  assert.equal(a.clean.twins.blocked, 1);
});

test('aggregate: a failed review is left out, not counted as a miss', () => {
  const res = fixture();
  res.caseRuns[2] = { ...res.caseRuns[2], error: 'AI failed: timeout' };
  const a = aggregate(res);
  assert.deepEqual([a.groups.def.hits, a.groups.def.trials], [2, 2]);
});

test('compare: gained and lost per planted bug; warns when the cases hash differs', () => {
  const a = fixture();
  const b = fixture({ label: 'a7', casesHash: 'h2' });
  b.caseRuns = b.caseRuns.map((cr) => (cr.case === 'js-ttl' ? { ...cr, findings: [] } : cr.case === 'js-loop' ? { ...cr, findings: [f({ file: 'a.js', line: 5, title: 'off by one' })] } : cr));
  const c = compare(a, b);
  assert.equal(c.warnings.length, 1);
  assert.match(c.warnings[0], /cases differ/);
  const byCase = Object.fromEntries(c.changes.map((x: { case: string; change: string }) => [x.case, x.change]));
  assert.deepEqual(byCase, { 'js-ttl': 'lost', 'js-loop': 'gained' });
  assert.equal(compare(a, fixture()).warnings.length, 0);
});

test('markdown: a results fixture renders the expected table', () => {
  const md = renderMarkdown([{ ...fixture(), file: 'x.json' }]);
  assert.match(md, /\| Needs the code of a function it calls \(1\) \| 2 of 3 \| 1 of 1 \|/);
  assert.match(md, /\| Visible in the change \(1\) \| 1 of 3 \| 0 of 1 \|/);
  assert.match(md, /\| False alarms \| 2, in 2 of 6 reviews \|/);
  assert.match(md, /\| Clean changes blocked \(major or worse\) \| 1 of 6 \|/);
  assert.match(md, /sonnet \(claude-sonnet-5-5\)/);
  assert.match(md, /\[bench\/results\/x\.json\]/);
  assert.doesNotMatch(md, /\d%/, 'fractions, not percentages');
});

// --- the cases themselves ---

interface Case {
  id: string;
  name: string;
  lang: string;
  message: string;
  set: string;
  twin?: string;
  source?: string;
  base: string;
  change: string;
  planted: Array<{ file: string; match: string; needs: string; about?: string; what: string }>;
}
const cases: Case[] = existsSync(CASES) ? loadCases(CASES, ROOT) : [];

function files(dir: string, base = dir, out: string[] = []): string[] {
  for (const e of readdirSync(dir).sort()) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) files(p, base, out);
    else out.push(relative(base, p).replaceAll('\\', '/'));
  }
  return out;
}

test('every case loads: files exist, "match" is found once in change/, "about" compiles, twins have an identical change/ and point at each other, clean cases have no planted bugs', () => {
  assert.ok(cases.length > 0, 'bench/cases/ has cases');
  const byId = new Map(cases.map((c) => [c.id, c]));
  for (const c of cases) {
    const where = `bench/cases/${c.id}`;
    assert.ok(c.name && c.lang && c.message, `${where}: name, lang and message`);
    assert.ok(['dev', 'holdout'].includes(c.set), `${where}: set is dev or holdout`);
    assert.ok(existsSync(c.base) && existsSync(c.change), `${where}: base/ and change/`);
    assert.ok(Array.isArray(c.planted), `${where}: planted is a list`);
    for (const p of c.planted) {
      assert.ok(GROUPS.includes(p.needs), `${where}: needs is one of ${GROUPS.join(', ')}`);
      assert.ok(p.what, `${where}: what`);
      // the demo stores dot files as dot-name (see copyTree)
      const stored = p.file.split('/').map((s) => (s.startsWith('.') ? `dot-${s.slice(1)}` : s)).join('/');
      const file = join(c.change, existsSync(join(c.change, p.file)) ? p.file : stored);
      assert.ok(existsSync(file), `${where}: ${p.file} is in change/`);
      const n = readFileSync(file, 'utf8').split('\n').filter((l) => l.includes(p.match)).length;
      assert.equal(n, 1, `${where}: "${p.match}" is on exactly one line of change/${p.file}`);
      if (!c.source) {
        assert.ok(p.about, `${where}: about`);
        // "\b" in JSON is a backspace, not a word boundary: regex backslashes are written "\\b"
        assert.doesNotMatch(p.about ?? '', /[\u0000-\u001f]/, `${where}: about has a control character (write \\\\b, not \\b, in JSON)`);
        assert.doesNotThrow(() => new RegExp(p.about ?? '', 'i'), `${where}: about compiles`);
      }
    }
    if (c.twin) {
      const t = byId.get(c.twin);
      assert.ok(t, `${where}: its twin ${c.twin} exists`);
      if (!t) continue;
      assert.equal(t.twin, c.id, `${where}: ${c.twin} points back`);
      assert.equal(t.set, c.set, `${where}: twins are in the same set`);
      assert.notEqual(c.planted.length === 0, t.planted.length === 0, `${where}: one twin has the bug, the other is clean`);
      const ours = files(c.change);
      assert.deepEqual(ours, files(t.change), `${where}: same files in change/ as its twin`);
      for (const name of ours) assert.equal(readFileSync(join(c.change, name), 'utf8'), readFileSync(join(t.change, name), 'utf8'), `${where}: change/${name} is the same as its twin's`);
      const differ = [...new Set([...files(c.base), ...files(t.base)])].filter((name) => !existsSync(join(c.base, name)) || !existsSync(join(t.base, name)) || readFileSync(join(c.base, name), 'utf8') !== readFileSync(join(t.base, name), 'utf8'));
      assert.equal(differ.length, 1, `${where}: exactly one base/ file differs from its twin's (${differ.join(', ')})`);
    }
  }
});

test('the cases: 20 with a bug, 12 clean, the demo; 7 + 3 held out; the hash is stable', () => {
  const bug = cases.filter((c) => c.planted.length && !c.source);
  const clean = cases.filter((c) => !c.planted.length);
  assert.equal(bug.length, 20);
  assert.equal(clean.length, 12);
  assert.equal(cases.filter((c) => c.source).length, 1);
  assert.equal(bug.filter((c) => c.set === 'holdout').length, 7);
  assert.equal(clean.filter((c) => c.set === 'holdout').length, 3);
  assert.match(casesHash(cases), /^[0-9a-f]{16}$/);
  assert.equal(casesHash(cases), casesHash(loadCases(CASES, ROOT)));
});

test('rules only, no network: rules flag no clean case and none of the planted logic bugs', { timeout: 300_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'tollbar-bench-test-'));
  try {
    for (const c of cases.filter((x) => !x.source)) {
      const dir = join(work, c.id);
      execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
      copyTree(c.base, dir, 'demo00000000000000000000');
      commitAll(dir, 'Project before the change');
      copyTree(c.change, dir, 'demo00000000000000000000');
      commitAll(dir, c.message);
      const r = await review({ cwd: dir, commit: 'HEAD', ai: false, cache: false, checkRegistry: false, maxFindings: 100, minSeverity: 'info' });
      const found = [...r.findings, ...r.hidden];
      if (!c.planted.length) {
        assert.deepEqual(found.map((x) => `${x.rule} ${x.file}:${x.line}`), [], `bench/cases/${c.id}: clean, and the rules flag nothing`);
        continue;
      }
      for (const p of resolvePlanted(c, dir).filter((x: { needs: string }) => x.needs !== 'rule')) {
        const near = found.filter((x) => x.file === p.file && Math.abs(x.line - p.line) <= 3);
        assert.deepEqual(near.map((x) => x.rule), [], `bench/cases/${c.id}: a logic bug, no rule on it (${p.file}:${p.line})`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('docs/benchmark.md is exactly what bench/results/*.json render to', (t) => {
  const dir = join(ROOT, 'bench', 'results');
  const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json')) : [];
  if (!names.length) {
    t.skip('no published results yet');
    return;
  }
  const list = names.map((n) => ({ ...JSON.parse(readFileSync(join(dir, n), 'utf8')), file: n }));
  assert.equal(readFileSync(join(ROOT, 'docs', 'benchmark.md'), 'utf8'), renderMarkdown(list), 'run: npm run bench -- --md');
});

test('the bench is not in the npm package', () => {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
  const paths: string[] = JSON.parse(out)[0].files.map((x: { path: string }) => x.path);
  assert.ok(paths.length > 10);
  assert.deepEqual(paths.filter((p) => p.startsWith('bench/') || p.startsWith('tools/')), []);
});
