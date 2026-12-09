import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review } from '../src/review.ts';
import { dryRunLines } from '../src/report.ts';

const KEY = 'sk-ant-api03-' + 'abcdefghijklmnopqrstuvwxyz0123456789abcdefghijkl';

// Split so secret scanners (GitHub's, tollbar's own) don't take test data for a real private key.
const PK = 'PRIVATE ' + 'KEY';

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

test('--dry-run: .env files, keys, dumps and logs are left to the rules; secrets in code are masked whole', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-d-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  const body = 'MIIEpAIBAAKCAQEA1x2y3z4w5v6u7t8s9r0q1p2o3n4m5l6k7j8i9h0g1f2e3d4c';
  writeFileSync(join(dir, '.env'), 'DB_HOST=localhost\nDB_PASSWORD=EnvPassword123\n');
  writeFileSync(join(dir, 'deploy.pem'), `-----BEGIN RSA ${PK}-----\n${body}\n-----END RSA ${PK}-----\n`);
  writeFileSync(join(dir, 'dump.sql'), "INSERT INTO users VALUES (1, 'ana@example.org', 'DumpHash456');\n");
  writeFileSync(join(dir, 'key.js'), `const k = \`-----BEGIN ${PK}-----\n${body.replace('MIIEp', 'MIIEq')}\n-----END ${PK}-----\`;\nmodule.exports = k;\n`);
  writeFileSync(join(dir, 'wp-config.php'), "<?php\ndefine('DB_PASSWORD', 'WpPassword789');\n");
  writeFileSync(join(dir, 'docker-compose.yml'), 'services:\n  db:\n    environment:\n      - POSTGRES_PASSWORD=ComposePass321\n');
  writeFileSync(join(parent, 'config.yml'), 'ai:\n  provider: openai-compatible\n  base_url: http://127.0.0.1:9/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\ncheck_registry: false\n');
  const saved = process.env.TOLLBAR_CONFIG;
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  process.env.TOLLBAR_TEST_KEY = 'x';
  try {
    const dump = join(parent, 'sent.txt');
    const r = await review({ cwd: dir, uncommitted: true, dryRun: true, dumpFile: dump });
    assert.deepEqual(r.dryRun?.files.sort(), ['docker-compose.yml', 'key.js', 'wp-config.php']);
    const flagged = new Set(r.findings.filter((f) => f.rule === 'sensitive-file').map((f) => f.file));
    for (const f of ['.env', 'deploy.pem', 'dump.sql']) assert.ok(flagged.has(f), `the rules still flag ${f}`);
    const sent = readFileSync(dump, 'utf8');
    for (const secret of ['EnvPassword123', 'MIIEp', 'MIIEq', 'DumpHash456', 'WpPassword789', 'ComposePass321']) {
      assert.ok(!sent.includes(secret), `${secret} never reaches the dump`);
    }
    assert.ok(sent.includes('module.exports = k;'), 'the code around a masked key is still sent');
    assert.deepEqual(r.dryRun?.secretFiles.sort(), ['.env', 'deploy.pem', 'dump.sql']);
    assert.match(dryRunLines(r).join('\n'), /Nunca se mandan \(secretos o datos; solo los ven las reglas\): /);
  } finally {
    if (saved === undefined) delete process.env.TOLLBAR_CONFIG;
    else process.env.TOLLBAR_CONFIG = saved;
    delete process.env.TOLLBAR_TEST_KEY;
    rmSync(parent, { recursive: true, force: true });
  }
});
