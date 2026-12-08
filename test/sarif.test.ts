import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review } from '../src/review.ts';
import { renderSarif } from '../src/sarif.ts';
import type { Finding } from '../src/types.ts';

test('--format sarif: what GitHub code scanning needs, rule and AI findings, security severity', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-sarif-'));
  const dir = join(parent, 'r');
  mkdirSync(join(dir, 'my app'), { recursive: true });
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'my app', 'ui.js'), 'export const v = 1;\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  writeFileSync(join(dir, 'my app', 'ui.js'), 'export const v = 1;\nexport const greet = (el, name) => { el.innerHTML = `<b>${name}</b>`; };\n');
  writeFileSync(join(parent, 'config.yml'), 'ai:\n  provider: none\ncheck_registry: false\n');
  const saved = process.env.TOLLBAR_CONFIG;
  process.env.TOLLBAR_CONFIG = join(parent, 'config.yml');
  try {
    const r = await review({ cwd: dir, uncommitted: true, ai: false });
    const xss = r.findings.find((f) => f.rule === 'js-inner-html');
    assert.ok(xss, 'the rule flags the innerHTML line');

    // Add what an AI review would have found, to check how those are grouped.
    const ai = (over: Partial<Finding>): Finding => ({
      id: `ai-${over.title}`,
      source: 'ai',
      file: 'my app/ui.js',
      line: 2,
      severity: 'major',
      category: 'bug',
      title: 't',
      explanation: 'e',
      ...over,
    });
    r.findings.push(
      ai({ title: 'Total ignores the discount', fix: 'Subtract it before tax.' }),
      ai({ title: 'Token in a [log](x) line', category: 'security', severity: 'minor', line: 0 }),
      ai({ title: 'Anyone can read other orders', category: 'security', severity: 'critical' }),
    );
    r.aiErrors.push('The AI timed out.');

    const s = JSON.parse(renderSarif(r, '9.9.9'));
    assert.equal(s.version, '2.1.0');
    const run = s.runs[0];
    assert.equal(run.tool.driver.name, 'tollbar');
    assert.equal(run.tool.driver.semanticVersion, '9.9.9');
    const rules = run.tool.driver.rules;
    const ids = rules.map((x: { id: string }) => x.id);
    assert.deepEqual([...ids].sort(), ['ai/bug', 'ai/security', 'js-inner-html']);
    for (const x of rules) {
      assert.ok(x.shortDescription.text && x.fullDescription.text && x.help.text, `${x.id} has the texts GitHub requires`);
    }

    assert.equal(run.results.length, 4);
    for (const res of run.results) {
      assert.equal(rules[res.ruleIndex].id, res.ruleId, 'ruleIndex points at its rule');
      const loc = res.locations[0].physicalLocation;
      assert.equal(loc.artifactLocation.uri, 'my%20app/ui.js', 'relative to the repo root, URI-encoded');
      assert.ok(loc.region.startLine >= 1);
      assert.ok(res.fingerprints['tollbar/v1']);
      assert.equal(res.partialFingerprints, undefined, 'left to upload-sarif, which computes the one GitHub uses');
    }

    const rule = (id: string) => rules[ids.indexOf(id)];
    assert.equal(rule('js-inner-html').properties.tags.includes('security'), true);
    assert.ok(rule('js-inner-html').properties['security-severity']);
    assert.equal(rule('ai/bug').properties['security-severity'], undefined, 'only security rules get a security severity');
    assert.equal(rule('ai/security').properties['security-severity'], '9.5', 'the worst finding of the rule sets it');
    assert.equal(rule('ai/security').defaultConfiguration.level, 'error');

    const byTitle = (s0: string) => run.results.find((x: { message: { text: string } }) => x.message.text.startsWith(s0));
    assert.equal(byTitle('Total ignores').level, 'error');
    assert.match(byTitle('Total ignores').message.text, /^Total ignores the discount\n\ne\n\n(Fix|Arreglo): Subtract it before tax\.$/);
    const minor = byTitle('Token in a \\[log\\](x) line');
    assert.ok(minor, 'brackets that would read as a link are escaped');
    assert.equal(minor.level, 'warning');
    assert.equal(minor.locations[0].physicalLocation.region.startLine, 1, 'line 0 becomes line 1');

    const notes = run.invocations[0].toolExecutionNotifications;
    assert.ok(notes.some((n: { level: string; message: { text: string } }) => n.level === 'warning' && n.message.text === 'The AI timed out.'));
  } finally {
    if (saved === undefined) delete process.env.TOLLBAR_CONFIG;
    else process.env.TOLLBAR_CONFIG = saved;
    rmSync(parent, { recursive: true, force: true });
  }
});
