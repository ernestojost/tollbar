import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeCodeRule } from '../src/rules/code.ts';
import { lang, m, resolveLanguage, setLang, t, L } from '../src/i18n.ts';
import { renderText, sevLabel } from '../src/report.ts';
import { findingEntry, parseLearnings, ruleEntry } from '../src/learnings.ts';
import type { FileDiff, Finding } from '../src/types.ts';
import type { ReviewResult } from '../src/review.ts';

const saved = process.env.TOLLBAR_LANG;
after(() => {
  process.env.TOLLBAR_LANG = saved;
  setLang(saved ?? 'es');
});

function english() {
  process.env.TOLLBAR_LANG = 'en';
  setLang('en');
}

test('language resolution: env wins, then config, then system', () => {
  process.env.TOLLBAR_LANG = 'en';
  assert.equal(resolveLanguage('es'), 'en');
  delete process.env.TOLLBAR_LANG;
  assert.equal(resolveLanguage('es'), 'es');
  assert.equal(resolveLanguage('pt'), 'pt');
  setLang('pt');
  assert.equal(lang(), 'en'); // other languages: interface in English, AI answers in pt
  setLang('es-UY');
  assert.equal(lang(), 'es');
  assert.equal(t('hola', 'hi'), 'hola');
  assert.equal(m(L('hola', 'hi')), 'hola');
});

test('rules and report speak English', async () => {
  english();
  const file: FileDiff = { path: 'a.php', status: 'modified', binary: false, hunks: [], added: [{ n: 3, text: '$wpdb->query("DELETE FROM t WHERE id = $id");' }], removedCount: 0 };
  const [f] = (await makeCodeRule([]).check(file, { root: '.', readFile: () => '', checkRegistry: false })) as Finding[];
  assert.equal(f.title, 'SQL query built with variables (SQL injection)');
  assert.match(f.fix!, /^Use \$wpdb->prepare\(\)/);
  assert.equal(sevLabel('critical'), 'CRITICAL');

  const r = {
    root: '.', range: { label: 'last commit (abc1234)' }, files: [file], added: 1, removed: 0,
    findings: [f], hidden: [], hiddenCount: 0, dropped: [], suppressed: [], notes: [], aiErrors: [],
    ai: null, calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, durationMs: 100,
    light: 'red', gate: 'major', blocked: true, config: { budgetUsdMonth: undefined },
  } as unknown as ReviewResult;
  const out = renderText(r, false);
  assert.match(out, /\[BLOCKED\] 1 serious problem: don't ship this\./);
  assert.match(out, /Fix: Use \$wpdb/);
  assert.match(out, /Prompt for your agent/);
  assert.match(out, /no AI \(rules only\)/);
  assert.doesNotMatch(out, /Arreglo|archivos|revisión/);
});

test('learnings: English entries are understood too', () => {
  english();
  const entry = ruleEntry('debug-print', 'tools/**', '');
  assert.equal(entry, '- ignore rule `debug-print` in `tools/**`: does not apply to this project.');
  assert.deepEqual(parseLearnings(entry).rules, [{ rule: 'debug-print', glob: 'tools/**' }]);
  assert.deepEqual(parseLearnings('- ignorar regla `x` en `y/**`: z').rules, [{ rule: 'x', glob: 'y/**' }]);
  const f = { id: 'abcdefabcdef', file: 'a.js', title: 'T' } as Finding;
  assert.match(findingEntry(f, ''), /Not a problem\. <!-- fp:abcdefabcdef -->$/);
});
