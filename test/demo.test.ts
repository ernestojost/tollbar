import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoSource, renderDemo, runDemo } from '../src/demo.ts';

// A fake OpenAI-compatible AI that sees the logic bugs the rules can't, plus one thing nobody planted.
const AI_FINDINGS: Record<string, { line: number; title: string; evidence: string }[]> = {
  'routes/auth.js': [{ line: 16, title: 'Login accepts any password', evidence: 'const passwordOk = bcrypt.compare(password, user.password_hash);' }],
  'routes/orders.js': [{ line: 17, title: 'Anyone can read any order', evidence: "if (!rows[0]) return res.status(404).json({ error: 'Order not found' });" }],
  'cart.js': [{ line: 4, title: 'The first item is never charged', evidence: 'for (let i = 1; i < items.length; i++) {' }],
  'routes/coupons.js': [
    { line: 12, title: 'Expiry check is backwards', evidence: 'if (new Date() < new Date(coupon.expires_at)) {' },
    { line: 7, title: 'Coupons can be applied without logging in', evidence: "couponsRouter.post('/apply', async (req, res) => {" },
  ],
};

let server: Server;
let base = '';
before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const text = body.messages.map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
      const files = [...text.matchAll(/<diff archivo="([^"]+)"/g)].map((m) => m[1]);
      const findings = files.flatMap((file) =>
        (AI_FINDINGS[file] ?? []).map((f) => ({ file, ...f, severity: 'major', category: 'bug', explanation: 'e', fix: 'f', confidence: 0.9 })),
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ findings }) } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

function withEnv(config: string) {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-d-'));
  writeFileSync(join(parent, 'config.yml'), config);
  const vars = {
    TOLLBAR_CONFIG: join(parent, 'config.yml'),
    TOLLBAR_TEST_KEY: 'not-a-real-key',
    TOLLBAR_USAGE_FILE: join(parent, 'usage.json'),
    TOLLBAR_CACHE_SECRET_FILE: join(parent, 'cache-secret'),
  };
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(parent, { recursive: true, force: true });
  };
}

test('demo with rules only: the 9 rule problems, nothing else, and the folder is gone', async () => {
  const done = withEnv('ai:\n  provider: none\ncheck_registry: false\n');
  try {
    let shownWhileAiWorks = -1;
    const d = await runDemo({ ai: true, checkRegistry: false, onRules: (_r, planted) => (shownWhileAiWorks = planted.filter((p) => p.found).length) });
    assert.equal(d.planted.length, 13);
    assert.equal(shownWhileAiWorks, 9);
    const byRule = d.planted.filter((p) => p.by === 'rule');
    assert.deepEqual(
      byRule.filter((p) => p.foundBy !== 'rule').map((p) => `${p.file}:${p.line}`),
      [],
      'every problem meant for the rules is caught by a rule',
    );
    assert.equal(d.planted.filter((p) => p.by === 'ai' && p.found).length, 0);
    assert.deepEqual(d.extra.map((f) => `${f.file}:${f.line} ${f.rule}`), [], 'no false alarms');
    assert.equal(d.result.blocked, true);
    assert.equal(existsSync(d.dir), false, 'the sample project is deleted');
    const text = renderDemo(d, false);
    assert.match(text, /Encontró 9 de 13, solo con reglas/);
    assert.match(text, /Los otros 4 son errores de lógica/);
    assert.match(text, /FALTA IA\s+El login acepta cualquier contraseña/);
  } finally {
    done();
  }
});

test('demo with an AI: the logic bugs too, and what it flagged beyond the planted ones', async () => {
  const done = withEnv(`ai:\n  provider: openai-compatible\n  base_url: ${base}/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\n  verify: false\ncheck_registry: false\n`);
  try {
    const d = await runDemo({ ai: true, checkRegistry: false, keep: true });
    try {
      assert.equal(d.planted.filter((p) => p.found).length, 13);
      assert.deepEqual(d.planted.filter((p) => p.by === 'ai').map((p) => p.foundBy), ['ai', 'ai', 'ai', 'ai']);
      assert.deepEqual(d.extra.map((f) => `${f.file}:${f.line}`), ['routes/coupons.js:7']);
      const text = renderDemo(d, false);
      assert.match(text, /Encontró 13 de 13: 9 por reglas en [\d.]+ s, 4 por tu IA/);
      assert.match(text, /También marcó[^\n]*\n[^\n]*Coupons can be applied without logging in/);
      // --keep: the project stays, with the change as the last commit, ready for tollbar review --commit HEAD.
      assert.ok(existsSync(join(d.dir, '.env')));
      assert.match(readFileSync(join(d.dir, 'server.js'), 'utf8'), /sk_live_demo[0-9a-f]{20}/);
      assert.match(text, /quedó en/);
    } finally {
      rmSync(d.dir, { recursive: true, force: true });
    }
  } finally {
    done();
  }
});

test('the planted secrets never sit in the repo or the npm package as the real thing', () => {
  const server = readFileSync(join(demoSource(), 'change', 'server.js'), 'utf8');
  assert.doesNotMatch(server, /sk_live_[A-Za-z0-9]{16,}/);
  assert.ok(existsSync(join(demoSource(), 'change', 'dot-env')));
  assert.ok(!existsSync(join(demoSource(), 'change', '.env')));
});
