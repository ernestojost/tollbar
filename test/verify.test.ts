import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { review } from '../src/review.ts';
import { enclosingRanges, partsAbout, renderMarked, sameFileDefinitions } from '../src/definitions.ts';

// A fake OpenAI-compatible AI. The reviewer answers `plan.findings`; the verifier records what it got
// and drops the ids in `plan.drop` (or fails when its prompt has `plan.failOn`).
let server: Server;
let base = '';
const plan: { findings: unknown[]; drop: (id: string) => boolean; failOn?: string } = { findings: [], drop: () => false };
const verifyPrompts: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const text = body.messages.map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
      const reply = (content: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
      };
      if (/skeptical verifier/.test(text)) {
        verifyPrompts.push(text);
        if (plan.failOn && text.includes(plan.failOn)) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{"error":{"message":"boom"}}');
          return;
        }
        const ids = [...text.matchAll(/<finding id="(h\d+)">/g)].map((m) => m[1]);
        reply({ verdicts: ids.map((id) => ({ id, keep: !plan.drop(id), reason: 'checked' })) });
        return;
      }
      reply({ findings: plan.findings });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

async function run(files: Record<string, string>, changed: Record<string, string>) {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-v-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  const write = (fs: Record<string, string>) => {
    for (const [p, c] of Object.entries(fs)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
  };
  sh('init', '-q');
  write(files);
  sh('add', '.');
  sh('commit', '-q', '-m', 'base');
  write(changed);
  sh('add', '.');
  sh('commit', '-q', '-m', 'change');
  writeFileSync(join(parent, 'config.yml'), `ai:\n  provider: openai-compatible\n  base_url: ${base}/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\ncache: false\ncheck_registry: false\n`);
  const saved = { c: process.env.TOLLBAR_CONFIG, k: process.env.TOLLBAR_TEST_KEY, u: process.env.TOLLBAR_USAGE_FILE };
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  process.env.TOLLBAR_TEST_KEY = 'x';
  process.env.TOLLBAR_USAGE_FILE = join(parent, 'usage.json');
  verifyPrompts.length = 0;
  try {
    return await review({ cwd: dir, commit: 'HEAD', maxFindings: 500, minSeverity: 'info' });
  } finally {
    for (const [k, v] of [['TOLLBAR_CONFIG', saved.c], ['TOLLBAR_TEST_KEY', saved.k], ['TOLLBAR_USAGE_FILE', saved.u]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(parent, { recursive: true, force: true });
  }
}

const finding = (file: string, line: number, evidence: string, severity = 'major') => ({ file, line, severity, category: 'bug', title: `Problem on line ${line}`, explanation: 'e', fix: 'f', suggestion: '', evidence, confidence: 0.9 });

test('verify: the prompt has the whole function with "+" on added lines, and the definitions and usages the reviewer saw', async () => {
  const cache = '/** ttl is in seconds. */\nfunction setCached(key, value, ttl) {\n  store.set(key, { value, expires: Date.now() + ttl * 1000 });\n}\nmodule.exports = { setCached };\n';
  const before = "const { setCached } = require('../lib/cache');\n\nrouter.get('/', async (req, res) => {\n  const rows = await db.all('select * from products');\n  res.json(rows);\n});\n";
  const after = "const { setCached } = require('../lib/cache');\n\nrouter.get('/', async (req, res) => {\n  const rows = await db.all('select * from products');\n  setCached('products', rows, 15 * 60 * 1000);\n  res.json(rows);\n});\n";
  plan.findings = [finding('routes/products.js', 5, "setCached('products', rows, 15 * 60 * 1000);")];
  plan.drop = () => false;
  plan.failOn = undefined;
  const r = await run({ 'lib/cache.js': cache, 'routes/products.js': before }, { 'routes/products.js': after });
  assert.equal(verifyPrompts.length, 1);
  const p = verifyPrompts[0];
  assert.match(p, /<file path="routes\/products\.js">\n<code>\n {4}3│ router\.get\('\/', async \(req, res\) => \{\n {4}4│ {3}const rows/);
  assert.match(p, /\+ {3}5│ {3}setCached\('products', rows, 15 \* 60 \* 1000\);/);
  assert.match(p, / {4}7│ \}\);\n<\/code>/);
  assert.match(p, /<definitions>\nsetCached — lib\/cache\.js:2\n {4}1│ \/\*\* ttl is in seconds\. \*\/\n/);
  assert.match(p, /<finding id="h0">\nroutes\/products\.js:5 \[major\/bug\]/);
  assert.match(p, /lines starting with "\+" were added or modified/);
  assert.equal(r.findings.length, 1);
});

/** a.js with `n` added lines, each one its own finding. */
function many(n: number, severity: (i: number) => string = () => 'major') {
  const lines = Array.from({ length: n }, (_, i) => `const v${i} = compute(${i});`);
  plan.findings = lines.map((l, i) => finding('a.js', i + 1, l, severity(i)));
  return { files: { 'a.js': 'const v = 0;\n' }, changed: { 'a.js': `${lines.join('\n')}\n` } };
}

test('verify: 31 findings go out in 3 calls and every one gets a verdict', async () => {
  const c = many(31);
  plan.drop = () => true;
  plan.failOn = undefined;
  const r = await run(c.files, c.changed);
  assert.equal(verifyPrompts.length, 3);
  const ids = verifyPrompts.flatMap((p) => [...p.matchAll(/<finding id="(h\d+)">/g)].map((m) => m[1]));
  assert.equal(new Set(ids).size, 31);
  assert.equal(r.findings.filter((f) => f.source === 'ai').length, 0, 'all 31 were checked and dropped');
  assert.equal(r.dropped.filter((d) => d.stage === 'verify').length, 31);
  assert.equal(r.stages.verify.calls, 3);
});

test('verify: past 60, major ones stay with a note and minor ones are dropped with a reason', async () => {
  const c = many(66, (i) => (i < 63 ? 'major' : 'minor'));
  plan.drop = () => false;
  plan.failOn = undefined;
  const r = await run(c.files, c.changed);
  assert.equal(verifyPrompts.length, 4);
  const ai = r.findings.filter((f) => f.source === 'ai');
  assert.equal(ai.length, 63, '60 checked and kept, 3 major unchecked kept');
  assert.ok(r.notes.some((n) => /3 (findings were not double-checked|hallazgos no se verificaron)/.test(n)), r.notes.join(' | '));
  const gone = r.dropped.filter((d) => /too many findings|demasiados hallazgos/.test(d.reason));
  assert.equal(gone.length, 3);
  assert.ok(gone.every((d) => d.finding.severity === 'minor' && d.stage === 'verify'));
});

test('verify: one failed group keeps its findings', async () => {
  const c = many(31);
  plan.drop = () => true;
  plan.failOn = '<finding id="h15">';
  const r = await run(c.files, c.changed);
  assert.equal(verifyPrompts.length, 3);
  assert.equal(r.findings.filter((f) => f.source === 'ai').length, 15, 'the failed group of 15 stays');
  assert.ok(r.aiErrors.some((e) => /verification|verificación/.test(e)));
  plan.failOn = undefined;
});

test('enclosingRanges: the biggest function up to 80 lines; a longer one is its first line plus a window; loose code gets 15 lines around', () => {
  const small = ['const a = 1;', 'function outer(x) {', '  return items.map((i) => {', '    return i * x;', '  });', '}', 'const b = 2;'];
  assert.deepEqual(enclosingRanges(small, 3, 'a.js'), [[1, 5]]);
  const big = ['function huge() {', ...Array.from({ length: 120 }, (_, i) => `  step(${i});`), '}'];
  assert.deepEqual(enclosingRanges(big, 70, 'a.js'), [[0, 0], [45, 95]]);
  const loose = Array.from({ length: 50 }, (_, i) => `x${i} = ${i}`);
  assert.deepEqual(enclosingRanges(loose, 30, 'a.py'), [[15, 45]]);
  const py = ['import os', '', 'def total(items):', '    s = 0', '    for i in items:', '        s += i', '    return s', '', 'x = 1'];
  assert.deepEqual(enclosingRanges(py, 5, 'shop/cart.py'), [[2, 6]]);
});

test('renderMarked: "+" on added lines, ranges joined, "..." between', () => {
  const lines = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const out = renderMarked(lines, [[0, 1], [1, 2], [6, 7]], new Set([2, 7]));
  assert.equal(out, '    1│ a\n+   2│ b\n    3│ c\n    ...\n+   7│ g\n    8│ h');
});

test('partsAbout: only the definitions and usages of names in the code shown', () => {
  const defs = 'setCached — lib/cache.js:2\n    2│ function setCached(k, v, ttl) {\n    3│ }\ngetCached — lib/cache.js:8\n    8│ function getCached(k) {\n    9│ }';
  assert.equal(partsAbout(defs, "setCached('x', rows, 900);", 'definitions'), 'setCached — lib/cache.js:2\n    2│ function setCached(k, v, ttl) {\n    3│ }');
  const uses = '"half" is used in:\n  src/a.js:3: half(2)\n"double" is used in:\n  src/b.js:9: double(1)';
  assert.equal(partsAbout(uses, 'export function double(x) {', 'usages'), '"double" is used in:\n  src/b.js:9: double(1)');
  assert.equal(partsAbout('', 'x', 'usages'), '');
});

test('sameFileDefinitions: functions of the same file the shown code calls, from outside it; not ones already sent or shown', () => {
  const lines = [
    '/** A quest unlocks only after the one before it. */',
    'function questSingle(player, id) {',
    '  if (!player.done.includes(prev(id))) return [];',
    '  return [id];',
    '}',
    'function prev(id) {',
    '  return id;',
    '}',
    '',
    'export function onCraft(player, item) {',
    "  const ids = [...questSingle(player, 'q_' + item)];",
    '  this.save(player);',
    '  other.questSingle(player);',
    '  return helper(ids);',
    '}',
    'function helper(ids) {',
    '  return ids;',
    '}',
  ];
  const ranges: Array<[number, number]> = [[9, 14]];
  const out = sameFileDefinitions('src/core/achievements.js', lines, ranges, '');
  assert.match(out, /^questSingle — src\/core\/achievements\.js:2\n    1│ \/\*\* A quest unlocks only after the one before it\. \*\/\n    2│ function questSingle\(player, id\) \{/);
  assert.match(out, /helper — src\/core\/achievements\.js:16/);
  assert.doesNotMatch(out, /^prev — /m, 'prev is called only inside questSingle, not in the code shown');
  // already in the <definitions> the check gets: not repeated
  const already = 'helper — lib/other.js:3\n    3│ function helper() {}';
  assert.doesNotMatch(sameFileDefinitions('src/core/achievements.js', lines, ranges, already), /^helper — /m);
  // shown already (inside the ranges): not repeated
  assert.doesNotMatch(sameFileDefinitions('src/core/achievements.js', lines, [[9, 17]], ''), /^helper — /m);
  assert.equal(sameFileDefinitions('README.md', lines, ranges, ''), '');
});
