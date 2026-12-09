import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDiff, matchesAny } from '../src/diff.ts';
import { compactPair, renderDiff } from '../src/context.ts';
import { packageName } from '../src/rules/imports.ts';
import { redactSecrets } from '../src/rules/secrets.ts';
import { makeCodeRule } from '../src/rules/code.ts';
import { extractJson } from '../src/llm.ts';
import type { FileDiff } from '../src/types.ts';

const DIFF = `diff --git a/src/a.js b/src/a.js
index 111..222 100644
--- a/src/a.js
+++ b/src/a.js
@@ -1,3 +1,4 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 export { a };
diff --git a/new.php b/new.php
new file mode 100644
--- /dev/null
+++ b/new.php
@@ -0,0 +1,2 @@
+<?php
+echo 1;
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
`;

// Split so secret scanners (GitHub's, tollbar's own) don't take test data for a real private key.
const PK = 'PRIVATE ' + 'KEY';

test('parseDiff numbers added lines on the new side', () => {
  const files = parseDiff(DIFF);
  assert.equal(files.length, 3);
  assert.deepEqual(files[0].added, [
    { n: 2, text: 'const b = 3;' },
    { n: 3, text: 'const c = 4;' },
  ]);
  assert.equal(files[0].removedCount, 1);
  assert.equal(files[1].status, 'added');
  assert.equal(files[1].path, 'new.php');
  assert.equal(files[2].binary, true);
});

test('renderDiff keeps new-side line numbers', () => {
  const out = renderDiff(parseDiff(DIFF)[0]);
  assert.match(out, /\+    2│ const b = 3;/);
  assert.match(out, /-     │ const b = 2;/);
  assert.match(out, /     4│ export/);
});

test('compactPair shows only the changed middle of a long line', () => {
  const before = 'x'.repeat(5000) + 'OLD' + 'y'.repeat(5000);
  const after = 'x'.repeat(5000) + 'NEW' + 'y'.repeat(5000);
  const r = compactPair(before, after);
  assert.ok(r.after.length < 400);
  assert.match(r.after, /⟦NEW⟧/);
  assert.match(r.before, /⟦OLD⟧/);
});

test('globs', () => {
  assert.ok(matchesAny('package-lock.json', ['package-lock.json']));
  assert.ok(matchesAny('web/vendor/lib/a.php', ['**/vendor/**']));
  assert.ok(matchesAny('vendor/a.php', ['vendor/**']));
  assert.ok(matchesAny('assets/app.min.js', ['*.min.js']));
  assert.ok(!matchesAny('src/app.js', ['*.min.js', 'vendor/**']));
});

test('packageName', () => {
  assert.equal(packageName('lodash/merge'), 'lodash');
  assert.equal(packageName('@scope/pkg/deep'), '@scope/pkg');
  assert.equal(packageName('./local'), null);
  assert.equal(packageName('node:fs'), null);
  assert.equal(packageName('fs'), null);
  assert.equal(packageName('@/components/x'), null);
  assert.equal(packageName('astro:content'), null);
});

test('redactSecrets hides keys but keeps placeholders', () => {
  assert.equal(redactSecrets('k = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz"'), 'k = "[REDACTED]"');
  assert.equal(redactSecrets(`$password = 'hunter2hunter2';`), `$password = '[REDACTED]';`);
  assert.equal(redactSecrets(`password: "your-password-here"`), `password: "your-password-here"`);
});

test('redactSecrets: the whole private key, env-style secrets with or without quotes, define(), and not code', () => {
  const body = 'MIIEpAIBAAKCAQEA1x2y3z4w5v6u7t8s9r0q1p2o3n4m5l6k7j8i9h0g1f2e3d4c';
  // tollbar masks one line at a time: the header and the body lines are masked separately
  assert.equal(redactSecrets(`-----BEGIN RSA ${PK}-----`), '[REDACTED]');
  assert.equal(redactSecrets(body), '[REDACTED]');
  assert.equal(redactSecrets(`  "${body}" +`), '  "[REDACTED]" +');
  assert.equal(redactSecrets(`{"private_key": "-----BEGIN ${PK}-----\\n${body}\\n-----END ${PK}-----\\n"}`), '{"private_key": "[REDACTED]');
  assert.equal(redactSecrets('DB_PASSWORD=Sup3rS3cretValue'), 'DB_PASSWORD=[REDACTED]');
  assert.equal(redactSecrets('      - POSTGRES_PASSWORD=Sup3rS3cretValue'), '      - POSTGRES_PASSWORD=[REDACTED]');
  assert.equal(redactSecrets('export GITHUB_TOKEN=abc123def456'), 'export GITHUB_TOKEN=[REDACTED]');
  assert.equal(redactSecrets("SECRET_KEY = 'django-insecure-9x8y7z6w'"), "SECRET_KEY = '[REDACTED]'");
  assert.equal(redactSecrets("define('DB_PASSWORD', 'Wp-Pass-9876543');"), "define('DB_PASSWORD', '[REDACTED]');");
  assert.equal(redactSecrets("define('AUTH_KEY', 'put your unique phrase here');"), "define('AUTH_KEY', 'put your unique phrase here');");
  // left alone: numbers, placeholders, code, lowercase names, ordinary long words
  for (const line of [
    'MAX_TOKENS=4096',
    'DB_PASSWORD=${DB_PASSWORD}',
    'API_KEY=changeme',
    'SECRET_KEY = get_secret()',
    'SECRET_KEY = settings.SECRET_KEY',
    'const password = req.body.password;',
    'integrity: sha512-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ==',
    'aVeryLongIdentifierWithoutAnyDigitsInItAtAllOk',
  ]) assert.equal(redactSecrets(line), line, line);
});

function fileWith(path: string, lines: string[]): FileDiff {
  return {
    path,
    status: 'modified',
    binary: false,
    hunks: [],
    added: lines.map((text, i) => ({ n: i + 1, text })),
    removedCount: 0,
  };
}

const ctx = { root: '.', readFile: () => '', checkRegistry: false };

test('code rules catch the classics and skip safe variants', async () => {
  const rule = makeCodeRule([]);
  const ids = async (path: string, lines: string[]) =>
    ((await rule.check(fileWith(path, lines), ctx)) as { rule?: string }[]).map((f) => f.rule);

  assert.deepEqual(await ids('a.php', ['$wpdb->query("DELETE FROM t WHERE id = $id");']), ['wp-sql-injection']);
  assert.deepEqual(await ids('a.php', ['$wpdb->query($wpdb->prepare("DELETE FROM t WHERE id = %d", $id));']), []);
  assert.deepEqual(await ids('a.php', ["echo esc_html($_GET['q']);"]), []);
  assert.deepEqual(await ids('a.js', ['const f = () => { debugger; };']), ['debug-js']);
  assert.deepEqual(await ids('a.js', ["el.innerHTML = '';"]), []);
  assert.deepEqual(await ids('a.js', ["if (el.innerHTML === '') {}"]), []);
  assert.deepEqual(await ids('a.js', ['el.innerHTML = `<b>${name}</b>`;']), ['js-inner-html']);
  // Escaped or sanitized values are not XSS; one raw value among escaped ones still is.
  assert.deepEqual(await ids('a.js', ['el.innerHTML = `Hello, <b>${escapeHtml(name)}</b>`;']), []);
  assert.deepEqual(await ids('a.js', ['el.innerHTML = `<i>${he.encode(a)}</i><b>${_.escape(b)}</b>`;']), []);
  assert.deepEqual(await ids('a.js', ['el.innerHTML = DOMPurify.sanitize(html);']), []);
  assert.deepEqual(await ids('a.js', ['el.innerHTML = `${escapeHtml(a)} ${b}`;']), ['js-inner-html']);
  assert.deepEqual(await ids('a.js', ['el.innerHTML = `${description(a)}`;']), ['js-inner-html']);
  assert.deepEqual(await ids('a.js', ['// ... rest of the code']), ['ai-truncated']);
});

test('extractJson finds JSON inside chatter', () => {
  assert.deepEqual(extractJson('Claro, acá va:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('bla {"findings":[]} bla'), { findings: [] });
  assert.throws(() => extractJson('nada'));
});
