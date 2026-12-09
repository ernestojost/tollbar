// The benchmark: reviews every case in bench/cases with a real AI, several times, and scores the result
// against the planted bugs. See bench/README.md. It calls the AI for real (your account).
// Not part of the npm package.
//
//   npm run bench -- [--runs 3] [--provider claude-cli] [--model sonnet] [--effort high] [--config file]
//                    [--label name] [--only id,id] [--set dev|holdout] [--no-ai] [--concurrency 3]
//                    [--resume] [--verbose] [--show-holdout] [--publish] [--note "what this run is"]
//   npm run bench -- --compare a.json b.json
//   npm run bench -- --rescore file.json [--verbose] [--show-holdout]
//   npm run bench -- --md
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { aggregate, casesHash, compare, loadCases, renderCompare, renderConsole, renderMarkdown, resolvePlanted } from './bench-lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CASES = join(ROOT, 'bench', 'cases');
const RESULTS = join(ROOT, 'bench', 'results');
const LOCAL = join(RESULTS, 'local');

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: 'string', default: '3' },
    provider: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    config: { type: 'string' },
    label: { type: 'string' },
    note: { type: 'string' },
    only: { type: 'string' },
    set: { type: 'string' },
    'no-ai': { type: 'boolean' },
    concurrency: { type: 'string', default: '3' },
    resume: { type: 'boolean' },
    verbose: { type: 'boolean' },
    'show-holdout': { type: 'boolean' },
    publish: { type: 'boolean' },
    compare: { type: 'boolean' },
    rescore: { type: 'string' },
    md: { type: 'boolean' },
  },
});

const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const view = { verbose: o.verbose, showHoldout: o['show-holdout'] };

if (o.md) {
  const files = existsSync(RESULTS) ? readdirSync(RESULTS).filter((f) => f.endsWith('.json')) : [];
  if (!files.length) fail('No published results in bench/results/ yet (npm run bench -- --publish).');
  const list = files.map((f) => ({ ...readJson(join(RESULTS, f)), file: f }));
  writeFileSync(join(ROOT, 'docs', 'benchmark.md'), renderMarkdown(list), 'utf8');
  console.log(`docs/benchmark.md written from ${files.length} result file${files.length === 1 ? '' : 's'}.`);
  process.exit(0);
}
if (o.compare) {
  if (positionals.length !== 2) fail('Usage: npm run bench -- --compare a.json b.json');
  const [a, b] = positionals.map(readJson);
  console.log(renderCompare(a, b, compare(a, b)));
  process.exit(0);
}
if (o.rescore) {
  const res = readJson(o.rescore);
  console.log(renderConsole(res, aggregate(res), view));
  process.exit(0);
}

// --- a run ---

const ai = !o['no-ai'];
const runs = ai ? Number(o.runs) : 0;
const concurrency = Math.max(1, Number(o.concurrency) || 1);
if (ai && !(runs >= 1)) fail('--runs must be 1 or more.');
// With --config, the AI is the one in that file (for the results and their name).
const fromFile = o.config ? (parseYaml(readFileSync(o.config, 'utf8'))?.ai ?? {}) : {};
const provider = o.provider ?? fromFile.provider ?? 'claude-cli';
const model = o.model ?? fromFile.model ?? (provider === 'claude-cli' || provider === 'anthropic' ? 'sonnet' : undefined);
const effort = o.effort ?? fromFile.effort;
if (o.config && (o.provider || o.model || o.effort)) fail('--config sets the AI: leave out --provider, --model and --effort.');
const label = o.label ?? (ai ? `${provider}_${model ?? 'default'}` : 'rules');

const all = loadCases(CASES, ROOT);
if (!all.length) fail('No cases in bench/cases/.');
const hash = casesHash(all);
const only = o.only ? new Set(o.only.split(',').map((s) => s.trim())) : null;
for (const id of only ?? []) if (!all.some((c) => c.id === id)) fail(`No case "${id}" in bench/cases/.`);
const cases = all.filter((c) => (!only || only.has(c.id)) && (!o.set || c.set === o.set));

const git = (args, cwd = ROOT) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const commit = git(['rev-parse', '--short', 'HEAD']);
const version = /VERSION = '([^']+)'/.exec(readFileSync(join(ROOT, 'src', 'version.ts'), 'utf8'))[1];

if (o.publish) {
  const why = [];
  if (!ai) why.push('--no-ai');
  if (only || o.set) why.push('only some cases (--only / --set)');
  if (runs < 3) why.push('fewer than 3 runs');
  if (git(['status', '--porcelain', '--', 'src', 'bench/cases', 'tools/bench.mjs', 'tools/bench-lib.mjs'])) why.push('uncommitted changes in src/, bench/cases/ or the bench itself (commit first, so the commit in the results is what ran)');
  if (why.length) fail(`Can't publish: ${why.join('; ')}.`);
}

// Everything tollbar reads from the machine goes to a throwaway folder: the person's config, usage and
// monthly cap stay out of it, and the results don't depend on them.
const work = mkdtempSync(join(tmpdir(), 'tollbar-bench-'));
const yamlStr = (s) => JSON.stringify(String(s));
process.env.TOLLBAR_CONFIG =
  o.config ??
  (() => {
    const f = join(work, 'config.yml');
    const lines = ['ai:', `  provider: ${yamlStr(provider)}`];
    if (model) lines.push(`  model: ${yamlStr(model)}`);
    if (effort) lines.push(`  effort: ${yamlStr(effort)}`);
    lines.push('  verify: true', '  concurrency: 1', '  fallbacks: false', '  timeout_seconds: 300', 'cache: false', 'check_registry: false', '');
    writeFileSync(f, lines.join('\n'), 'utf8');
    return f;
  })();
process.env.TOLLBAR_USAGE_FILE = join(work, 'usage.json');
process.env.TOLLBAR_LANG = 'en';
const { review } = await import('../src/review.ts');
const { copyTree, commitAll } = await import('../src/demo.ts');

/** A git repo with the case's project committed, then the change committed on top. */
function buildRepo(c) {
  const dir = mkdtempSync(join(work, `${c.id}-`));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const fakeKey = `demo${randomBytes(10).toString('hex')}`;
  copyTree(c.base, dir, fakeKey);
  commitAll(dir, c.source ? 'Little shop: products and login' : 'Project before the change');
  copyTree(c.change, dir, fakeKey);
  commitAll(dir, c.message ?? 'Change');
  return dir;
}

const keep = (f) => ({ file: f.file, line: f.line, severity: f.severity, category: f.category, title: f.title, explanation: f.explanation, fix: f.fix, evidence: f.evidence, source: f.source, rule: f.rule, confidence: f.confidence });
const opts = (c, dir, withAi) => ({ cwd: dir, commit: 'HEAD', cache: false, maxFindings: 100, minSeverity: 'info', gate: 'major', ai: withAi, checkRegistry: c.checkRegistry ?? Boolean(c.source) });

// --- partial results: every finished review is appended, so a stopped run can go on (--resume) ---
mkdirSync(LOCAL, { recursive: true });
const partialFile = join(LOCAL, `${label}.partial.jsonl`);
const done = new Map();
if (o.resume && existsSync(partialFile)) {
  for (const line of readFileSync(partialFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (e.casesHash !== hash) fail(`${partialFile} is from other cases (${e.casesHash}); run without --resume.`);
    if (e.kind === 'rules' || !e.error) done.set(`${e.kind}:${e.case}:${e.run ?? 0}`, e);
  }
  console.error(`Resuming: ${done.size} reviews already done.`);
} else if (existsSync(partialFile)) rmSync(partialFile);
const save = (e) => {
  done.set(`${e.kind}:${e.case}:${e.run ?? 0}`, e);
  appendFileSync(partialFile, `${JSON.stringify({ ...e, casesHash: hash })}\n`, 'utf8');
};

const started = Date.now();
const planted = {};
const rules = {};
const meta = {};
try {
  // 1. Rules, once per case (no AI): also resolves where each planted bug ended up.
  for (const c of cases) {
    meta[c.id] = { name: c.name, lang: c.lang, set: c.set, twin: c.twin, clean: c.planted.length === 0, demo: Boolean(c.source) };
    const prev = done.get(`rules:${c.id}:0`);
    if (prev) {
      planted[c.id] = prev.planted;
      rules[c.id] = { findings: prev.findings };
      continue;
    }
    const dir = buildRepo(c);
    planted[c.id] = resolvePlanted(c, dir);
    const r = await review(opts(c, dir, false));
    rules[c.id] = { findings: [...r.findings, ...r.hidden].map(keep) };
    save({ kind: 'rules', case: c.id, planted: planted[c.id], findings: rules[c.id].findings });
  }
  console.error(`Rules ran on ${cases.length} case${cases.length === 1 ? '' : 's'}.`);

  // 2. The AI: every case, `runs` times, a few at a time. Run 1 of every case first, then run 2...
  const jobs = [];
  for (let run = 1; run <= runs; run++) for (const c of cases) if (!done.has(`ai:${c.id}:${run}`)) jobs.push({ c, run });
  const total = jobs.length;
  let finished = 0;
  const one = async ({ c, run }) => {
    const dir = buildRepo(c);
    let r;
    let tries = 0;
    let error;
    try {
      // Once more when the AI didn't answer everything (a timeout, a busy provider): that's not what's measured.
      do {
        tries++;
        r = await review(opts(c, dir, true));
      } while (r.aiStatus !== 'ran' && tries < 2);
      if (r.aiStatus !== 'ran') error = `AI ${r.aiStatus}${r.aiErrors[0] ? `: ${r.aiErrors[0].trim()}` : ''}`;
    } catch (e) {
      error = String(e?.message ?? e);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    const entry = {
      kind: 'ai',
      case: c.id,
      run,
      ms: r?.durationMs ?? 0,
      tries,
      aiStatus: r?.aiStatus ?? 'failed',
      stages: r?.stages,
      models: r?.aiModels ?? [],
      usd: r?.costUsd ?? 0,
      findings: r ? [...r.findings, ...r.hidden].map(keep) : [],
      dropped: r ? r.dropped.map((d) => ({ stage: d.stage, reason: d.reason, ...keep(d.finding) })) : [],
      error,
    };
    save(entry);
    finished++;
    const p = planted[c.id];
    const caught = p.filter((x) => x.needs !== 'rule' && entry.findings.some((f) => f.file === x.file && Math.abs(f.line - x.line) <= 3)).length;
    const aiN = p.filter((x) => x.needs !== 'rule').length;
    console.error(`[${finished}/${total}] ${c.id} run ${run}: ${error ? `ERROR ${error}` : `${aiN ? `${caught} of ${aiN} planted bug${aiN === 1 ? '' : 's'} near a finding, ` : 'clean, '}${entry.findings.length} finding${entry.findings.length === 1 ? '' : 's'}, ${(entry.ms / 1000).toFixed(0)} s`}`);
  };
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length) await one(queue.shift());
    }),
  );
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}

// --- the results file ---
const caseRuns = [];
for (let run = 1; run <= runs; run++) {
  for (const c of cases) {
    const e = done.get(`ai:${c.id}:${run}`);
    if (!e) continue;
    const { kind: _k, casesHash: _h, ...rest } = e;
    caseRuns.push(rest);
  }
}
const claudeVersion = (() => {
  if (!ai || provider !== 'claude-cli') return undefined;
  // one string, no arguments: on Windows claude may be a .cmd, which needs a shell
  const r = spawnSync('claude --version', { encoding: 'utf8', shell: true, windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : undefined;
})();
const date = new Date().toISOString().slice(0, 10);
const argv = process.argv.slice(2).filter((a) => a !== '--resume' && a !== '--publish');
const res = {
  schema: 1,
  label,
  note: o.note,
  date,
  finishedAt: new Date().toISOString(),
  tollbar: version,
  commit,
  casesHash: hash,
  provider: ai ? provider : 'none',
  model: ai ? model : undefined,
  models: [...new Set(caseRuns.flatMap((cr) => cr.models ?? []))].sort(),
  effort,
  claude: claudeVersion,
  node: process.version,
  platform: process.platform,
  runs,
  concurrency,
  command: `npm run bench -- ${argv.join(' ')}`.trim(),
  wallMs: Date.now() - started,
  cases: meta,
  planted,
  rules,
  caseRuns,
  errors: caseRuns.filter((cr) => cr.error).map((cr) => ({ case: cr.case, run: cr.run, error: cr.error })),
};

const name = o.publish ? `${date}_${res.provider}_${(model ?? 'default').replace(/[^\w.-]+/g, '-')}_${version}_${commit}_${label}.json` : `${label}.json`;
const out = o.publish ? join(RESULTS, name) : join(LOCAL, name);
if (o.publish && res.errors.length) {
  writeFileSync(join(LOCAL, `${label}.json`), JSON.stringify(res, null, 1), 'utf8');
  fail(`Not published: ${res.errors.length} review${res.errors.length === 1 ? '' : 's'} failed. Saved in bench/results/local/${label}.json; run again with --resume to retry them.`);
}
writeFileSync(out, `${JSON.stringify(res, null, 1)}\n`, 'utf8');
if (!res.errors.length) rmSync(partialFile, { force: true });

console.log(renderConsole(res, aggregate(res), view));
if (!ai) {
  // the dry run: where each planted bug resolved to, and every rule finding, case by case
  for (const c of cases) {
    const fs = rules[c.id].findings;
    const where = planted[c.id].map((p) => `${p.needs} ${p.file}:${p.line}`).join(', ') || 'clean';
    console.log(`  ${c.id.padEnd(28)} ${where}${fs.length ? `; rules: ${fs.map((f) => `${f.rule} ${f.file}:${f.line}`).join(', ')}` : ''}`);
  }
}
console.log('');
console.log(`Results: ${out.slice(ROOT.length + 1).replaceAll('\\', '/')}${o.publish ? ' (then: npm run bench -- --md)' : ''}`);
if (res.errors.length) {
  console.log(`${res.errors.length} review${res.errors.length === 1 ? '' : 's'} failed: npm run bench -- ${argv.join(' ')} --resume  retries them.`);
  process.exitCode = 1;
}

function fail(msg) {
  console.error(msg);
  process.exit(2);
}
