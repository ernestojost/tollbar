import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review } from '../src/review.ts';
import { dryRunLines } from '../src/report.ts';

const KEY = 'sk-ant-api03-' + 'abcdefghijklmnopqrstuvwxyz0123456789abcdefghijkl';

test('--dry-run: says what would go where, sends nothing, the dump has no secrets', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-d-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'package.json'), '{"name":"app","dependencies":{}}');
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  writeFileSync(join(dir, 'a.js'), `import x from 'some-undeclared-lib';\nexport const key = "${KEY}";\nexport const a = 2;\n`);
  writeFileSync(join(parent, 'config.yml'), 'ai:\n  provider: openai-compatible\n  base_url: http://127.0.0.1:9/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\n');
  const saved = process.env.TOLLBAR_CONFIG;
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  process.env.TOLLBAR_TEST_KEY = 'x';
  try {
    const dump = join(parent, 'sent.txt');
    const r = await review({ cwd: dir, uncommitted: true, dryRun: true, dumpFile: dump });
    assert.deepEqual(asked, [], 'no AI call and no npm lookup');
    assert.equal(r.calls, 0);
    assert.deepEqual(r.aiErrors, []);
    assert.equal(r.dryRun?.destination, '127.0.0.1:9');
    assert.deepEqual(r.dryRun?.files, ['a.js']);
    assert.ok((r.dryRun?.redacted ?? 0) >= 1);
    assert.ok(r.findings.some((f) => f.rule === 'secret'), 'rules still run locally');
    const sent = readFileSync(dump, 'utf8');
    assert.ok(sent.includes('export const a = 2;'));
    assert.ok(!sent.includes(KEY), 'the secret never reaches the dump');
    // What goes to the AI is in English, whatever language the person reads (test/.env sets es).
    assert.match(sent, /You are a senior code reviewer/);
    assert.match(sent, /<diff file="a\.js" status="/);
    assert.match(sent, /Review this change \(/);
    assert.doesNotMatch(sent, /Revisá|Sos un|<archivo|<usos|hallazgo/);
    assert.match(dryRunLines(r).join('\n'), /SIMULACRO|DRY RUN/);
  } finally {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.TOLLBAR_CONFIG;
    else process.env.TOLLBAR_CONFIG = saved;
    delete process.env.TOLLBAR_TEST_KEY;
    rmSync(parent, { recursive: true, force: true });
  }
});
