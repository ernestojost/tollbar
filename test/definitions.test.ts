import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { untrackedAsDiff } from '../src/diff.ts';
import { blockEnd, calledNames, definitionIndex, isDefinitionOf, pickDefinition, renderDefinitions } from '../src/definitions.ts';
import { renderUsages } from '../src/context.ts';
import { grepDefinitions, type GrepHit } from '../src/git.ts';
import { review } from '../src/review.ts';
import { dryRunLines } from '../src/report.ts';

/** A changed file whose every line is added. */
const added = (path: string, text: string) => untrackedAsDiff(path, text);

test('calledNames: calls with 2 or more arguments first, then 1, then none; keywords, builtins and own definitions left out', () => {
  const f = added(
    'routes/wallet.js',
    [
      "const { transfer } = require('../lib/ledger');",
      'async function sendCredits(req, res) {',
      '  const me = await currentMember(req);',
      '  if (!me) return res.status(401).end();',
      '  const rows = items.map((x) => x.id).filter(Boolean);',
      "  console.log('sending', JSON.stringify(rows));",
      '  refreshCache();',
      '  await transfer(me.walletId, req.body.to, Math.round(req.body.amount * 100));',
      '  const p = new PaymentClient(key, { retries: 3 });',
      '  this.save(p); // save(x) would be a ubiquitous method elsewhere',
      '  return res.json({ ok: true });',
      '}',
    ].join('\n'),
  );
  const names = calledNames(f);
  assert.deepEqual(
    names.map((n) => n.name),
    ['transfer', 'PaymentClient', 'currentMember', 'save', 'refreshCache'],
  );
  assert.deepEqual(names.find((n) => n.name === 'transfer'), { name: 'transfer', args: 3 });
  assert.equal(names.find((n) => n.name === 'refreshCache')?.args, 0);
});

test('calledNames: strings and comments are not calls; only code files', () => {
  const f = added('app.py', 'def handler(event):\n    print("call_me(1, 2) inside a string")  # and_me(3, 4) in a comment\n    return compute_total(event, 2)\n');
  assert.deepEqual(calledNames(f).map((n) => n.name), ['compute_total']);
  assert.deepEqual(calledNames(added('notes.md', 'call_me(1, 2)\n')), []);
});

test('isDefinitionOf: functions, consts holding functions, methods, object members and exports; not calls', () => {
  const yes = [
    'function transfer(to, from, amount) {',
    'export async function transfer(to, from) {',
    'const transfer = async (to, from) => {',
    'export const transfer = (to: string, from: string): Promise<void> => {',
    'let transfer = function (a, b) {',
    '  async transfer(to, from) {',
    '  public transfer(to: string): void {',
    '  transfer: function (to, from) {',
    'exports.transfer = async function (to) {',
    'module.exports.transfer = (a) => a;',
    'def transfer(to, frm, amount):',
    '    def transfer(self, to):',
    'public function transfer($to, $from) {',
    'func transfer(to string) error {',
    'class transfer {',
  ];
  const no = [
    'await transfer(a, b);',
    'const x = transfer(a, b);',
    'transferAll(a, b) {',
    'function retransfer(a) {',
    'if (transfer(a)) {',
    "const transfer = require('./ledger').transfer;",
  ];
  for (const l of yes) assert.ok(isDefinitionOf(l, 'transfer'), l);
  for (const l of no) assert.ok(!isDefinitionOf(l, 'transfer'), l);
});

test('blockEnd: braces (not the ones in the parameters), Python indentation, one-expression arrows', () => {
  const js = ['function a({ x, y } = {}) {', '  if (x) {', "    return '}';", '  }', '  return y;', '}', 'function b() {}'];
  assert.equal(blockEnd(js, 0, 'a.js'), 5);
  const arrow = ['const twice = (n) =>', '  n * 2;', 'const other = 1;'];
  assert.equal(blockEnd(arrow, 0, 'a.js'), 1);
  const py = ['def total(items,', '          tax):', '    s = 0', '', '    for i in items:', '        s += i', '    return s * tax', '', 'def other():', '    pass'];
  assert.equal(blockEnd(py, 0, 'shop/cart.py'), 6);
});

const hit = (file: string, line: number, text = 'function x() {'): GrepHit => ({ file, line, text });

test('pickDefinition: the only one; else the file it imports; else the same folder; else none', () => {
  const f = added('routes/products.js', "const cache = require('../lib/cache');\nsetCached(KEY, rows, 900);\n");
  assert.equal(pickDefinition([hit('lib/cache.js', 8)], f, f.added.map((l) => l.text).join('\n'))?.file, 'lib/cache.js');
  const content = f.added.map((l) => l.text).join('\n');
  assert.equal(pickDefinition([hit('lib/cache.js', 8), hit('admin/cache-old.js', 3)], f, content)?.file, 'lib/cache.js');
  assert.equal(pickDefinition([hit('lib/a.js', 1), hit('routes/b.js', 1)], f, content)?.file, 'routes/b.js');
  assert.equal(pickDefinition([hit('lib/a.js', 1), hit('other/b.js', 1)], f, content), null, 'two unrelated ones: send neither');
  // index files are named by their folder
  const g = added('src/app.js', "import { send } from './mailer';\nsendWelcome(user, 'es');\n");
  assert.equal(pickDefinition([hit('src/mailer/index.js', 4), hit('legacy/notify.js', 9)], g, g.added.map((l) => l.text).join('\n'))?.file, 'src/mailer/index.js');
});

test('pickDefinition: one in the changed file itself is sent only when <file> does not show it', () => {
  const small = added('src/a.js', 'function helper(a, b) {\n  return a - b;\n}\nhelper(1, 2);\n');
  const text = small.added.map((l) => l.text).join('\n');
  assert.equal(pickDefinition([hit('src/a.js', 1), hit('lib/helper.js', 1)], small, text), null, 'the whole file is shown already');
  const long = Array.from({ length: 400 }, (_, i) => (i === 10 ? 'function helper(a, b) {' : `const v${i} = ${i};`)).join('\n');
  const diff = { ...added('src/a.js', long), hunks: [{ header: '@@ -390,1 +390,2 @@', newStart: 390, lines: ['+helper(1, 2);'] }] } as ReturnType<typeof added>;
  assert.equal(pickDefinition([hit('src/a.js', 11)], diff, long)?.line, 11);
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-defs-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' });
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  return dir;
}

test('grepDefinitions: one git grep at the reviewed commit, not the working tree', () => {
  const dir = repo({ 'lib/cache.js': '// ttl in seconds\nfunction setCached(key, value, ttl) {\n  store.set(key, value, ttl * 1000);\n}\n', 'lib/other.js': 'setCached(1, 2, 3);\n' });
  try {
    // the working tree says something else: the commit is what is reviewed
    writeFileSync(join(dir, 'lib/cache.js'), 'function setCached(key, value, ttlMs) {}\n');
    const hits = grepDefinitions(dir, { base: 'HEAD~1', head: 'HEAD', label: '', includeUntracked: false }, ['setCached', 'nothing$here']);
    assert.deepEqual(hits, [{ file: 'lib/cache.js', line: 2, text: 'function setCached(key, value, ttl) {' }]);
    const wt = grepDefinitions(dir, { base: 'HEAD', head: 'WORKTREE', label: '', includeUntracked: true }, ['setCached']);
    assert.equal(wt[0].text, 'function setCached(key, value, ttlMs) {}');
    // staged (the pre-commit hook): what is in the index
    execFileSync('git', ['add', 'lib/cache.js'], { cwd: dir });
    writeFileSync(join(dir, 'lib/cache.js'), 'function setCached(k, v, minutes) {}\n');
    const staged = grepDefinitions(dir, { base: 'HEAD', head: 'INDEX', label: '', includeUntracked: false }, ['setCached']);
    assert.equal(staged[0].text, 'function setCached(key, value, ttlMs) {}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A made-up key, in two pieces so scanners of this repo don't take it for a real one.
const FAKE_KEY = 'sk_' + 'live_51HxQy2eZvKYlo2C0aBcDeFgHiJkLmNoPq';

test('renderDefinitions: comment above, numbered body, secrets masked, ignored and test files left out, capped', () => {
  const lib = [
    '/** Keeps value for ttl seconds. */',
    'function setCached(key, value, ttl) {',
    `  const token = '${FAKE_KEY}';`,
    '  store.set(key, { value, expires: Date.now() + ttl * 1000 });',
    '}',
  ].join('\n');
  const files: Record<string, string> = { 'lib/cache.js': lib, 'vendor/cache.js': 'function getCached(k) {\n}\n', 'test/fixtures.js': 'function loadFixture(n) {\n}\n' };
  const f = added('routes/products.js', "const { setCached } = require('../lib/cache');\nsetCached(KEY, rows, 15 * 60 * 1000);\ngetCached(KEY);\nloadFixture(1);\n");
  const read = (p: string) => files[p] ?? null;
  const hits: GrepHit[] = [hit('lib/cache.js', 2, 'function setCached(key, value, ttl) {'), hit('vendor/cache.js', 1, 'function getCached(k) {'), hit('test/fixtures.js', 1, 'function loadFixture(n) {')];
  const index = definitionIndex(hits, ['setCached', 'getCached', 'loadFixture'], ['vendor/**']);
  const d = renderDefinitions(f, f.added.map((l) => l.text).join('\n'), index, read);
  assert.equal(d.count, 1);
  assert.deepEqual(d.sources, ['lib/cache.js']);
  assert.match(d.text, /^setCached — lib\/cache\.js:2\n {4}1│ \/\*\* Keeps value for ttl seconds\. \*\/\n {4}2│ function setCached/);
  assert.doesNotMatch(d.text, /sk_live_51/);
  assert.match(d.text, /5│ \}$/);

  // a long one: the first 24 lines and how many more
  const long = ['function bigOne(a, b) {', ...Array.from({ length: 40 }, (_, i) => `  step${i}(a, b);`), '}'].join('\n');
  const g = added('src/x.js', 'bigOne(1, 2);\n');
  const dl = renderDefinitions(g, 'bigOne(1, 2);', definitionIndex([hit('src/big.js', 1, 'function bigOne(a, b) {')], ['bigOne'], []), () => long);
  assert.match(dl.text, / {5}│ \.\.\. \[18 more lines\]$/);
  assert.equal(dl.text.split('\n').length, 26);
});

test('renderUsages: files in ignore are left out', () => {
  const dir = repo({ 'src/price.js': 'export function formatPrice(c) {}\n', 'src/cart.js': 'formatPrice(1);\n', 'vendor/old.js': 'formatPrice(2);\n' });
  try {
    const f = added('src/price.js', 'export function formatPrice(c) {}\n');
    const all = renderUsages(dir, f, ['formatPrice']);
    assert.match(all, /vendor\/old\.js/);
    const some = renderUsages(dir, f, ['formatPrice'], ['vendor/**']);
    assert.match(some, /src\/cart\.js/);
    assert.doesNotMatch(some, /vendor/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review --dry-run: the definitions go in the dump and the summary says from where', async () => {
  const dir = repo({
    'lib/ledger.js': '/** Credits toWalletId, debits fromWalletId. */\nasync function transfer(toWalletId, fromWalletId, amountCents) {\n  return db.move(fromWalletId, toWalletId, amountCents);\n}\nmodule.exports = { transfer };\n',
    'routes/wallet.js': "const { transfer } = require('../lib/ledger');\n",
  });
  const cfg = join(dir, '..', `${dir.split(/[\\/]/).pop()}-config.yml`);
  try {
    writeFileSync(join(dir, 'routes/wallet.js'), "const { transfer } = require('../lib/ledger');\n\nasync function send(me, to, amount) {\n  await transfer(me.walletId, to.walletId, amount);\n}\n");
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'send credits'], { cwd: dir });
    writeFileSync(cfg, 'ai:\n  provider: openai-compatible\n  base_url: http://127.0.0.1:9/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\n');
    const dump = join(dir, '..', `${dir.split(/[\\/]/).pop()}-dump.txt`);
    const before = process.env.TOLLBAR_CONFIG;
    process.env.TOLLBAR_CONFIG = cfg;
    process.env.TOLLBAR_TEST_KEY = 'x';
    try {
      const r = await review({ cwd: dir, commit: 'HEAD', dryRun: true, dumpFile: dump, checkRegistry: false });
      assert.deepEqual(r.dryRun?.definitions, { count: 1, files: ['lib/ledger.js'] });
      assert.ok(dryRunLines(r).some((l) => /the code of 1 function the change calls, from: lib\/ledger\.js/.test(l) || /1 función que el cambio llama, de: lib\/ledger\.js/.test(l)));
      const { readFileSync } = await import('node:fs');
      const text = readFileSync(dump, 'utf8');
      assert.match(text, /<definitions>\ntransfer — lib\/ledger\.js:2\n {4}1│ \/\*\* Credits toWalletId, debits fromWalletId\. \*\/\n/);
      assert.match(text, /<definitions> shows, when it could be found/);
      rmSync(dump, { force: true });
    } finally {
      if (before === undefined) delete process.env.TOLLBAR_CONFIG;
      else process.env.TOLLBAR_CONFIG = before;
      delete process.env.TOLLBAR_TEST_KEY;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cfg, { force: true });
  }
});
