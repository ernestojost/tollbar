import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCodeRule } from '../src/rules/code.ts';
import { appendEntry, findingEntry, IGNORE_REPLY, isSuppressed, parseLearnings, ruleEntry } from '../src/learnings.ts';
import type { FileDiff, Finding } from '../src/types.ts';

function fileWith(path: string, lines: string[], status: FileDiff['status'] = 'modified'): FileDiff {
  return { path, status, binary: false, hunks: [], added: lines.map((text, i) => ({ n: i + 1, text })), removedCount: 0 };
}

async function ids(path: string, lines: string[], content = '', status: FileDiff['status'] = 'modified') {
  const rule = makeCodeRule([]);
  const ctx = { root: '.', readFile: () => content || lines.join('\n'), checkRegistry: false };
  return ((await rule.check(fileWith(path, lines, status), ctx)) as Finding[]).map((f) => f.rule).sort();
}

test('WordPress pack: catches risky code', async () => {
  assert.deepEqual(await ids('a.php', ['$wpdb->prepare("SELECT * FROM t WHERE id = $id");']), ['wp-prepare-interpolated']);
  assert.deepEqual(await ids('a.php', ["add_action('wp_ajax_nopriv_vote', 'vote');"]), ['wp-ajax-nopriv-no-nonce']);
  assert.deepEqual(await ids('a.php', ["add_action('admin_post_save', 'save');"]), ['wp-admin-no-capability']);
  assert.deepEqual(await ids('a.php', ["'permission_callback' => '__return_true',"]), ['wp-rest-open']);
  assert.deepEqual(await ids('a.php', ["update_option('x', $_POST['x']);"]), ['php-option-raw', 'wp-missing-nonce']);
  assert.deepEqual(await ids('a.php', ['move_uploaded_file($f["tmp_name"], $dest);']), ['php-upload-unchecked']);
  assert.deepEqual(await ids('a.php', ['extract($_POST);']), ['php-extract-input']);
  assert.deepEqual(await ids('a.php', ["$html = file_get_contents($_GET['url']);"]), ['php-ssrf-lfi']);
  assert.deepEqual(await ids('a.php', ["wp_redirect($_GET['to']);"]), ['php-open-redirect']);
  assert.deepEqual(await ids('a.php', ["curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, false);"]), ['tls-verify-off']);
  assert.deepEqual(await ids('a.js', ['const agent = new https.Agent({ rejectUnauthorized: false });']), ['tls-verify-off']);
  assert.deepEqual(await ids('a.php', ['$h = md5($password);']), ['php-weak-password-hash']);
  assert.deepEqual(await ids('a.php', ['if ($token == $expected) {']), ['php-loose-secret-compare']);
  assert.deepEqual(await ids('a.php', ['if ($expected != $hash) {']), ['php-loose-secret-compare']);
  assert.deepEqual(await ids('a.php', ["echo $_SERVER['PHP_SELF'];"]), ['php-xss']);
});

test('WordPress pack: safe variants stay quiet', async () => {
  assert.deepEqual(await ids('a.php', ['$wpdb->prepare("SELECT * FROM t WHERE id = %d", $id);']), []);
  assert.deepEqual(await ids('a.php', ["add_action('wp_ajax_nopriv_vote', 'vote');", "check_ajax_referer('vote');"]), []);
  assert.deepEqual(await ids('a.php', ["add_action('admin_post_save', 'save');", "if (!current_user_can('manage_options')) wp_die();"]), []);
  assert.deepEqual(await ids('a.php', ["check_admin_referer('save');", "update_option('x', sanitize_text_field($_POST['x']));"]), []);
  assert.deepEqual(await ids('a.php', ['move_uploaded_file($f, $d);', '$t = wp_check_filetype($n);']), []);
  assert.deepEqual(await ids('a.php', ["wp_safe_redirect($_GET['to']);"]), []);
  assert.deepEqual(await ids('a.php', ['if ($token === $expected) {', 'if (hash_equals($a, $token)) {', 'if ($a !== $hash) {']), []);
  assert.deepEqual(await ids('a.php', ['$h = password_hash($password, PASSWORD_DEFAULT);']), []);
});

test('wp-direct-access only for new plugin files without ABSPATH', async () => {
  const lines = ['<?php', "add_action('init', 'x');"];
  assert.deepEqual(await ids('wp-content/plugins/p/p.php', lines, '', 'added'), ['wp-direct-access']);
  assert.deepEqual(await ids('wp-content/plugins/p/p.php', ['<?php', "defined('ABSPATH') || exit;", "add_action('init', 'x');"], '', 'added'), []);
  assert.deepEqual(await ids('wp-content/plugins/p/p.php', lines, '', 'modified'), []);
  assert.deepEqual(await ids('src/app.php', lines, '', 'added'), []);
});

const F: Finding = {
  id: 'abcdef123456', source: 'rule', rule: 'debug-print', file: 'tools/dump.php', line: 3,
  severity: 'minor', category: 'deploy', title: 'Quedó un var_dump', explanation: '',
};

test('learnings: entries round-trip and suppress', () => {
  let text = appendEntry('', findingEntry(F, 'es un script interno\nde debug', '@ana'));
  assert.match(text, /^# Aprendizajes de tollbar/);
  assert.match(text, /- `tools\/dump.php`: "Quedó un var_dump". es un script interno de debug \(@ana\) <!-- fp:abcdef123456 -->/);
  text = appendEntry(text, ruleEntry('debug-print', 'tools/**', 'scripts internos'));
  const l = parseLearnings(text);
  assert.ok(l.fingerprints.has('abcdef123456'));
  assert.deepEqual(l.rules, [{ rule: 'debug-print', glob: 'tools/**' }]);
  assert.ok(isSuppressed(F, l));
  assert.ok(isSuppressed({ ...F, id: 'ffffffffffff', file: 'tools/other.php' }, l));
  assert.ok(!isSuppressed({ ...F, id: 'ffffffffffff', file: 'src/app.php' }, l));
  assert.ok(isSuppressed({ ...F, id: 'ffffffffffff', file: 'src/app.php' }, parseLearnings('- ignorar regla `debug-print`: no aplica')));
});

test('ignore replies', () => {
  for (const s of ['ignorá esto', 'Ignorar, es a propósito', 'no marques esto', 'falso positivo', 'false positive', 'no aplica acá']) {
    assert.ok(IGNORE_REPLY.test(s), s);
  }
  for (const s of ['tenés razón, lo arreglo', 'gracias', '¿por qué?']) assert.ok(!IGNORE_REPLY.test(s), s);
});
