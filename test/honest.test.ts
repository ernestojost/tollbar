import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review } from '../src/review.ts';
import { renderText, shownLight } from '../src/report.ts';
import { telegramText } from '../src/notify.ts';

function setup(personal: string) {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-h-'));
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
  writeFileSync(join(dir, 'a.js'), 'export const a = 2;\nexport function twice(x) {\n  return x * 2;\n}\n');
  const userFile = join(parent, 'config.yml');
  writeFileSync(userFile, personal);
  const saved = { c: process.env.TOLLBAR_CONFIG, k: process.env.TOLLBAR_TEST_KEY };
  process.env.TOLLBAR_CONFIG = userFile;
  process.env.TOLLBAR_TEST_KEY = 'not-a-real-key';
  return {
    dir,
    done: () => {
      if (saved.c === undefined) delete process.env.TOLLBAR_CONFIG;
      else process.env.TOLLBAR_CONFIG = saved.c;
      if (saved.k === undefined) delete process.env.TOLLBAR_TEST_KEY;
      else process.env.TOLLBAR_TEST_KEY = saved.k;
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

// An OpenAI-compatible endpoint on a port nothing listens on: every AI call fails fast.
const DEAD_AI = 'ai:\n  provider: openai-compatible\n  base_url: http://127.0.0.1:9/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\n  timeout_seconds: 5\ncheck_registry: false\n';

test('rules only: the green says the logic was not reviewed', async () => {
  const s = setup('ai:\n  provider: none\ncheck_registry: false\n');
  try {
    const r = await review({ cwd: s.dir, uncommitted: true });
    assert.equal(r.aiStatus, 'off');
    assert.equal(shownLight(r), 'green');
    assert.match(renderText(r, false), /\[OK\] No encontré problemas\. Solo reglas: la lógica no se revisó\./);
  } finally {
    s.done();
  }
});

test('the AI fails: not an OK, and --require-ai turns it into exit 4', async () => {
  const s = setup(DEAD_AI);
  try {
    const r = await review({ cwd: s.dir, uncommitted: true });
    assert.equal(r.aiStatus, 'failed');
    assert.equal(r.light, 'green', 'the rules found nothing');
    assert.equal(shownLight(r), 'yellow');
    assert.equal(r.aiMissing, false, 'not required by default');
    const text = renderText(r, false);
    assert.match(text, /\[SIN IA\] No encontré problemas\. La IA no respondió/);
    assert.doesNotMatch(text, /\[OK\]/);
    assert.match(telegramText(r, 'repo'), /🟡 .*SIN IA/);

    const strict = await review({ cwd: s.dir, uncommitted: true, requireAi: true });
    assert.equal(strict.aiMissing, true);
    assert.equal(strict.blocked, false, 'exit 4 is separate from the gate');
    assert.ok(strict.notes.some((n) => /require_ai/.test(n)));
  } finally {
    s.done();
  }
});

test('--no-ai is a choice, not a failure', async () => {
  const s = setup(DEAD_AI);
  try {
    const r = await review({ cwd: s.dir, uncommitted: true, ai: false, requireAi: true });
    assert.equal(r.aiStatus, 'off');
    assert.equal(r.aiMissing, false);
  } finally {
    s.done();
  }
});
