import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review } from '../src/review.ts';
import { renderText } from '../src/report.ts';

// A fake OpenAI-compatible AI: reports one bug in a.js and records which files each call was sent.
let server: Server;
let base = '';
const sent: string[][] = [];

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const text = body.messages.map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
      const files = [...text.matchAll(/<diff archivo="([^"]+)"/g)].map((m) => m[1]);
      sent.push(files);
      const findings = files.includes('a.js')
        ? [{ file: 'a.js', line: 2, severity: 'major', category: 'bug', title: 'Doubles instead of halving', explanation: 'e', fix: 'f', evidence: 'return x * 2;', confidence: 0.9 }]
        : [];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ findings }) } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

function setup() {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-c-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  for (const n of ['a', 'b', 'c']) writeFileSync(join(dir, `${n}.js`), `export const ${n} = 1;\n`);
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  writeFileSync(join(dir, 'a.js'), 'export function half(x) {\n  return x * 2;\n}\n');
  writeFileSync(join(dir, 'b.js'), 'export const b = 2;\n');
  writeFileSync(join(dir, 'c.js'), 'export const c = 2;\n');
  const userFile = join(parent, 'config.yml');
  writeFileSync(userFile, `ai:\n  provider: openai-compatible\n  base_url: ${base}/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\n  verify: false\ncheck_registry: false\n`);
  const saved = { c: process.env.TOLLBAR_CONFIG, k: process.env.TOLLBAR_TEST_KEY, u: process.env.TOLLBAR_USAGE_FILE, x: process.env.TOLLBAR_CACHE_SECRET_FILE };
  process.env.TOLLBAR_CONFIG = userFile;
  process.env.TOLLBAR_TEST_KEY = 'not-a-real-key';
  process.env.TOLLBAR_USAGE_FILE = join(parent, 'usage.json');
  process.env.TOLLBAR_CACHE_SECRET_FILE = join(parent, 'cache-secret');
  sent.length = 0;
  return {
    dir,
    parent,
    run: (extra: { cache?: boolean } = {}) => review({ cwd: dir, uncommitted: true, ...extra }),
    done: () => {
      for (const [k, v] of [['TOLLBAR_CONFIG', saved.c], ['TOLLBAR_TEST_KEY', saved.k], ['TOLLBAR_USAGE_FILE', saved.u], ['TOLLBAR_CACHE_SECRET_FILE', saved.x]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

test('the same change is reviewed by the AI once; only what changed goes again', async () => {
  const s = setup();
  try {
    const first = await s.run();
    assert.equal(first.calls, 1);
    assert.deepEqual(sent[0].sort(), ['a.js', 'b.js', 'c.js']);
    assert.equal(first.findings.filter((f) => f.source === 'ai').length, 1);

    // Nothing changed: no call, same verdict, and it says so.
    const again = await s.run();
    assert.equal(again.calls, 0);
    assert.equal(again.aiStatus, 'ran');
    assert.deepEqual(again.cachedFiles.sort(), ['a.js', 'b.js', 'c.js']);
    assert.deepEqual(again.findings.map((f) => f.id), first.findings.map((f) => f.id));
    assert.match(renderText(again, false), /3 ya revisados/);

    // One file changed: only that one is sent.
    writeFileSync(join(s.dir, 'c.js'), 'export const c = 3;\n');
    const third = await s.run();
    assert.equal(third.calls, 1);
    assert.deepEqual(sent[sent.length - 1], ['c.js']);
    assert.equal(third.findings.filter((f) => f.source === 'ai').length, 1, 'the a.js finding comes back from memory');

    // --no-cache asks again for everything.
    const fresh = await s.run({ cache: false });
    assert.equal(fresh.calls, 1);
    assert.deepEqual(sent[sent.length - 1].sort(), ['a.js', 'b.js', 'c.js']);
  } finally {
    s.done();
  }
});

test('new project rules or learnings mean a new review', async () => {
  const s = setup();
  try {
    await s.run();
    mkdirSync(join(s.dir, '.tollbar'), { recursive: true });
    writeFileSync(join(s.dir, '.tollbar', 'rules.md'), 'Money is always in cents.\n');
    const r = await s.run();
    assert.equal(r.calls, 1);
    assert.deepEqual(r.cachedFiles, []);
  } finally {
    s.done();
  }
});

test('a failed AI call is not remembered', async () => {
  const s = setup();
  const saved = process.env.TOLLBAR_CONFIG!;
  try {
    writeFileSync(saved, 'ai:\n  provider: openai-compatible\n  base_url: http://127.0.0.1:9/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\n  verify: false\n  timeout_seconds: 5\ncheck_registry: false\n');
    const failed = await s.run();
    assert.equal(failed.aiStatus, 'failed');
    const again = await s.run();
    assert.equal(again.aiStatus, 'failed');
    assert.deepEqual(again.cachedFiles, []);
  } finally {
    s.done();
  }
});

test('answers saved on another machine are never reused', async () => {
  const s = setup();
  try {
    await s.run();
    assert.equal((await s.run()).calls, 0);
    // Same repo folder, .git and all, opened on a machine with a different secret.
    process.env.TOLLBAR_CACHE_SECRET_FILE = join(s.parent, 'other-machine-secret');
    const elsewhere = await s.run();
    assert.equal(elsewhere.calls, 1);
    assert.deepEqual(elsewhere.cachedFiles, []);
  } finally {
    s.done();
  }
});
