import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review } from '../src/review.ts';
import { looksLikeUse } from '../src/rules/removed.ts';

function repo() {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-r-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'price.js'), 'export function formatPrice(n) {\n  return `$${n.toFixed(2)}`;\n}\n\nexport function unusedHelper() {\n  return 1;\n}\n');
  writeFileSync(join(dir, 'cart.js'), "import { formatPrice } from './price.js';\n\nexport const label = (n) => formatPrice(n);\n");
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  const write = (p: string, body: string) => writeFileSync(join(dir, p), body);
  const saved = process.env.TOLLBAR_CONFIG;
  writeFileSync(join(parent, 'config.yml'), 'ai:\n  provider: none\ncheck_registry: false\n');
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  const rules = async () => (await review({ cwd: dir, uncommitted: true })).findings.filter((f) => f.rule === 'removed-still-used');
  return {
    dir,
    write,
    rules,
    done: () => {
      if (saved === undefined) delete process.env.TOLLBAR_CONFIG;
      else process.env.TOLLBAR_CONFIG = saved;
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

test('a removed function that other code still calls', async () => {
  const r = repo();
  try {
    r.write('price.js', 'export function unusedHelper() {\n  return 1;\n}\n');
    const [f, ...rest] = await r.rules();
    assert.equal(rest.length, 0);
    assert.equal(f.file, 'cart.js');
    assert.equal(f.severity, 'major');
    assert.match(f.title, /formatPrice/);
  } finally {
    r.done();
  }
});

test('a deleted file whose exports are still imported', async () => {
  const r = repo();
  try {
    unlinkSync(join(r.dir, 'price.js'));
    const found = await r.rules();
    assert.deepEqual(found.map((f) => f.title.match(/"(\w+)"/)?.[1]), ['formatPrice'], 'unusedHelper has no callers');
  } finally {
    r.done();
  }
});

test('moved or renamed in the same change, or unused: nothing to say', async () => {
  const r = repo();
  try {
    // moved to another file
    r.write('price.js', 'export function unusedHelper() {\n  return 1;\n}\n');
    r.write('money.js', 'export function formatPrice(n) {\n  return n.toFixed(2);\n}\n');
    assert.deepEqual(await r.rules(), []);
  } finally {
    r.done();
  }
  const r2 = repo();
  try {
    // signature changed: the definition is still there
    r2.write('price.js', 'export function formatPrice(n, currency = "$") {\n  return currency + n.toFixed(2);\n}\n\nexport function unusedHelper() {\n  return 1;\n}\n');
    assert.deepEqual(await r2.rules(), []);
    // removing something nobody uses
    r2.write('price.js', 'export function formatPrice(n) {\n  return `$${n.toFixed(2)}`;\n}\n');
    assert.deepEqual(await r2.rules(), []);
  } finally {
    r2.done();
  }
});

test('what counts as using a name', () => {
  assert.equal(looksLikeUse('const x = formatPrice(3);', 'formatPrice'), true);
  assert.equal(looksLikeUse("import { formatPrice } from './price.js';", 'formatPrice'), true);
  assert.equal(looksLikeUse('return <Projects items={list} />;', 'Projects'), true);
  assert.equal(looksLikeUse('<h2 className="title">Projects</h2>', 'Projects'), false, 'JSX text');
  assert.equal(looksLikeUse("const title = 'Projects';", 'Projects'), false, 'a string');
  assert.equal(looksLikeUse('obj.formatPrice(3)', 'formatPrice'), false, "someone else's method");
  assert.equal(looksLikeUse('export { formatPrice, other };', 'formatPrice'), true);
});
