// The benchmark's pure part: load the cases, score a review against the planted bugs, add up runs,
// compare two results, and render the console summary and docs/benchmark.md. No AI, no network.
// Used by tools/bench.mjs and test/bench.test.ts. Not part of the npm package.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** A finding this many lines away from a planted bug, in the same file, is on it (same as tollbar demo). */
export const NEAR = 3;
export const GROUPS = ['rule', 'diff', 'def', 'use'];
export const GROUP_LABEL = {
  rule: 'A rule sees it',
  diff: 'Visible in the change',
  def: 'Needs the code of a function it calls',
  use: 'Needs the callers of what changed',
};
const BLOCKING = new Set(['critical', 'major']);

/**
 * Every case under `dir` (a folder with case.json), sorted by id. The demo case points at another
 * folder (`source`, relative to the repo root) and takes its planted bugs from that folder's planted.json.
 * @returns {Array<{ id: string, dir: string, name: string, lang: string, set: 'dev'|'holdout', twin?: string, message: string, base: string, change: string, source?: string, planted: Array<{ file: string, match: string, needs: string, type?: string, about?: string, what?: string }> }>}
 */
export function loadCases(dir, repoRoot = join(dir, '..', '..')) {
  const out = [];
  for (const id of readdirSync(dir).sort()) {
    const caseFile = join(dir, id, 'case.json');
    if (!existsSync(caseFile)) continue;
    const c = JSON.parse(readFileSync(caseFile, 'utf8'));
    // `source` is relative to the case folder ("../../examples/demo") or, failing that, to the repo root
    const src = !c.source ? join(dir, id) : existsSync(join(dir, id, c.source)) ? join(dir, id, c.source) : join(repoRoot, c.source);
    let planted = c.planted ?? [];
    if (c.source) {
      const raw = JSON.parse(readFileSync(join(src, 'planted.json'), 'utf8'));
      planted = raw.map((p) => ({ file: p.file, match: p.match, needs: p.by === 'rule' ? 'rule' : 'diff', what: p.what }));
    }
    out.push({ ...c, id, dir: join(dir, id), base: join(src, 'base'), change: join(src, 'change'), planted, set: c.set ?? 'dev' });
  }
  return out;
}

function walk(dir, base = dir, out = []) {
  for (const e of readdirSync(dir).sort()) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, base, out);
    else out.push(p);
  }
  return out;
}

/** sha256 of every case file (paths and contents, sorted), plus the demo's source: any edit changes it. */
export function casesHash(cases) {
  const h = createHash('sha256');
  const roots = new Set();
  for (const c of cases) {
    roots.add(c.dir);
    roots.add(join(c.base, '..'));
  }
  for (const root of [...roots].sort()) {
    for (const f of walk(root)) {
      h.update(relative(join(root, '..'), f).replaceAll('\\', '/'));
      h.update('\0');
      h.update(readFileSync(f, 'utf8').replace(/\r\n/g, '\n'));
      h.update('\0');
    }
  }
  return h.digest('hex').slice(0, 16);
}

/** The planted bugs of a case with the line each one is on, read from the committed project. */
export function resolvePlanted(c, repoDir) {
  return c.planted.map((p) => {
    const lines = readFileSync(join(repoDir, p.file), 'utf8').split('\n');
    const i = lines.findIndex((l) => l.includes(p.match));
    if (i < 0) throw new Error(`bench case ${c.id}: "${p.match}" not found in ${p.file}`);
    return { file: p.file, line: i + 1, needs: p.needs, set: c.set, about: p.about, type: p.type, what: p.what };
  });
}

const text = (f) => [f.title, f.explanation, f.fix, f.evidence].filter(Boolean).join(' ');

function about(p, f) {
  return !p.about || new RegExp(p.about, 'i').test(text(f));
}

/** The nearest planted bug in the same file, at most NEAR lines away. */
function nearest(planted, f) {
  let best = -1;
  let dist = Infinity;
  planted.forEach((p, i) => {
    const d = Math.abs(p.line - f.line);
    if (p.file === f.file && d <= NEAR && d < dist) {
      best = i;
      dist = d;
    }
  });
  return best;
}

/**
 * Scores one review against the planted bugs.
 * - A shown finding near a planted bug whose text matches its `about`: a hit. Near but other reason: `near`.
 *   Near nothing: an extra (on a clean case, a false alarm).
 * - Dropped by the verifier on a planted bug (and about matches): `killed`; elsewhere: `removed` (a false alarm it took out).
 * - Dropped at validation on a planted bug: `invalid` (the model saw it but pointed at the wrong line).
 * Each planted bug ends as caught (by rule or ai), near, killed, invalid or missed.
 */
export function scoreRun(planted, findings, dropped = []) {
  const state = planted.map(() => ({ hits: [], near: [], killed: [], invalid: [] }));
  const extras = [];
  for (const f of findings) {
    const i = nearest(planted, f);
    if (i < 0) extras.push(f);
    else if (about(planted[i], f)) state[i].hits.push(f);
    else state[i].near.push(f);
  }
  let removed = 0;
  const removedList = [];
  for (const d of dropped) {
    if (d.stage !== 'verify' && d.stage !== 'invalid') continue;
    const i = nearest(planted, d);
    if (i >= 0 && about(planted[i], d)) state[i][d.stage === 'verify' ? 'killed' : 'invalid'].push(d);
    else if (d.stage === 'verify' && i < 0) {
      removed++;
      removedList.push(d);
    }
  }
  return {
    planted: planted.map((p, i) => {
      const s = state[i];
      const rule = s.hits.find((f) => f.source === 'rule');
      const hit = rule ?? s.hits[0];
      const status = hit ? 'caught' : s.near.length ? 'near' : s.killed.length ? 'killed' : s.invalid.length ? 'invalid' : 'missed';
      return { ...p, status, by: hit ? (rule ? 'rule' : 'ai') : undefined, finding: hit ?? s.near[0] ?? s.killed[0] ?? s.invalid[0] };
    }),
    extras,
    near: state.flatMap((s) => s.near),
    killed: state.reduce((n, s) => n + (s.hits.length ? 0 : s.killed.length ? 1 : 0), 0),
    removed,
    removedList,
  };
}

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/**
 * Adds up a results file: recall per group over runs, findings in most runs, per-run range, clean
 * changes (false alarms, blocked; twins apart), the second check, and cost.
 */
export function aggregate(res) {
  const runs = res.runs;
  const cases = res.cases;
  const byCase = new Map();
  for (const cr of res.caseRuns) byCase.set(cr.case, [...(byCase.get(cr.case) ?? []), cr]);

  const groups = Object.fromEntries(GROUPS.map((g) => [g, { planted: 0, hits: 0, trials: 0, most: 0, perRun: Array(runs).fill(0) }]));
  const perPlanted = [];
  const clean = { cases: 0, reviews: 0, falseAlarms: 0, withAny: 0, blocked: 0, twins: { reviews: 0, falseAlarms: 0, blocked: 0 }, list: [] };
  const extrasOnBugs = [];
  let killed = 0;
  let removed = 0;
  const near = [];

  // Rules: one pass, no AI.
  for (const [id, planted] of Object.entries(res.planted)) {
    const ruleOnly = planted.filter((p) => p.needs === 'rule');
    if (!ruleOnly.length) continue;
    const s = scoreRun(ruleOnly, res.rules[id]?.findings ?? []);
    for (const p of s.planted) {
      const g = groups.rule;
      g.planted++;
      g.trials++;
      if (p.status === 'caught') {
        g.hits++;
        g.most++;
        g.perRun = g.perRun.map((n) => n + 1);
      }
    }
  }
  const rulesClean = { falseAlarms: 0, blocked: 0 };
  for (const [id, meta] of Object.entries(cases)) {
    if (!meta.clean) continue;
    const fs = res.rules[id]?.findings ?? [];
    rulesClean.falseAlarms += fs.length;
    if (fs.some((f) => BLOCKING.has(f.severity))) rulesClean.blocked++;
  }

  for (const [id, meta] of Object.entries(cases)) {
    const planted = res.planted[id] ?? [];
    const crs = (byCase.get(id) ?? []).filter((cr) => !cr.error);
    if (meta.clean) clean.cases++;
    const aiPlanted = planted.map((p, i) => ({ p, i })).filter(({ p }) => p.needs !== 'rule');
    const counts = aiPlanted.map(() => 0);
    for (const cr of crs) {
      const s = scoreRun(planted, cr.findings, cr.dropped);
      killed += s.killed;
      removed += s.removed;
      near.push(...s.near.map((f) => ({ case: id, run: cr.run, ...f })));
      aiPlanted.forEach(({ p, i }, k) => {
        const g = groups[p.needs];
        if (!g) return;
        g.trials++;
        if (s.planted[i].status === 'caught') {
          g.hits++;
          counts[k]++;
          if (cr.run >= 1 && cr.run <= runs) g.perRun[cr.run - 1]++;
        }
      });
      if (meta.clean) {
        clean.reviews++;
        clean.falseAlarms += s.extras.length;
        if (s.extras.length) clean.withAny++;
        const blocked = s.extras.some((f) => BLOCKING.has(f.severity));
        if (blocked) clean.blocked++;
        if (meta.twin) {
          clean.twins.reviews++;
          clean.twins.falseAlarms += s.extras.length;
          if (blocked) clean.twins.blocked++;
        }
        clean.list.push(...s.extras.map((f) => ({ case: id, run: cr.run, ...f })));
      } else {
        extrasOnBugs.push(...s.extras.map((f) => ({ case: id, run: cr.run, ...f })));
      }
    }
    aiPlanted.forEach(({ p }, k) => {
      const g = groups[p.needs];
      if (!g) return;
      g.planted++;
      if (counts[k] * 2 > crs.length) g.most++;
      perPlanted.push({ case: id, set: meta.set, needs: p.needs, file: p.file, line: p.line, what: p.what, caught: counts[k], of: crs.length });
    });
  }

  const ok = res.caseRuns.filter((cr) => !cr.error);
  const stage = (k) => ok.reduce((a, cr) => ({ calls: a.calls + (cr.stages?.[k]?.calls ?? 0), input: a.input + (cr.stages?.[k]?.inputTokens ?? 0), output: a.output + (cr.stages?.[k]?.outputTokens ?? 0) }), { calls: 0, input: 0, output: 0 });
  const cost = {
    review: stage('review'),
    verify: stage('verify'),
    usd: ok.reduce((n, cr) => n + (cr.usd ?? 0), 0),
    medianMs: median(ok.map((cr) => cr.ms)),
    wallMs: res.wallMs ?? 0,
  };
  return { groups, perPlanted, clean, rulesClean, extrasOnBugs, killed, removed, near, cost, runs };
}

const frac = (a, b) => `${a} of ${b}`;
const k = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** What a person reads in the terminal after a bench run. */
export function renderConsole(res, agg, opts = {}) {
  const out = [];
  out.push(`tollbar bench · ${res.label} · ${res.provider}${res.model ? `, ${res.model}` : ''}${res.models?.length ? ` (${res.models.join(', ')})` : ''} · ${res.runs} run${res.runs === 1 ? '' : 's'} · cases ${res.casesHash}`);
  out.push('');
  for (const g of GROUPS) {
    const x = agg.groups[g];
    if (!x.planted || (g !== 'rule' && !res.runs)) continue;
    const range = g === 'rule' ? 'no AI' : `per run ${Math.min(...x.perRun)}-${Math.max(...x.perRun)} of ${x.planted}`;
    out.push(`  ${GROUP_LABEL[g].padEnd(40)} ${frac(x.hits, x.trials).padEnd(10)} most runs ${frac(x.most, x.planted).padEnd(9)} ${range}`);
  }
  const c = agg.clean;
  out.push('');
  if (!res.runs) {
    out.push(`  Rules alone on clean changes: ${agg.rulesClean.falseAlarms} finding${agg.rulesClean.falseAlarms === 1 ? '' : 's'}`);
    return out.join('\n');
  }
  out.push(`  Clean changes: ${c.falseAlarms} false alarm${c.falseAlarms === 1 ? '' : 's'} in ${c.withAny} of ${c.reviews} reviews; blocked ${c.blocked} (twins: ${c.twins.blocked} of ${c.twins.reviews})`);
  out.push(`  Rules alone on clean changes: ${agg.rulesClean.falseAlarms} finding${agg.rulesClean.falseAlarms === 1 ? '' : 's'}`);
  out.push(`  Second check: dropped ${agg.killed} planted bug${agg.killed === 1 ? '' : 's'} the reviewer had found; removed ${agg.removed} false alarm${agg.removed === 1 ? '' : 's'}`);
  out.push(`  Cost: ${agg.cost.review.calls + agg.cost.verify.calls} calls (${agg.cost.review.calls} review, ${agg.cost.verify.calls} verify), ${k(agg.cost.review.input + agg.cost.verify.input)} in / ${k(agg.cost.review.output + agg.cost.verify.output)} out, median ${(agg.cost.medianMs / 1000).toFixed(1)} s per change${agg.cost.usd ? `, ~US$${agg.cost.usd.toFixed(2)} API-equivalent` : ''}`);
  if (res.errors?.length) out.push(`  Errors: ${res.errors.length} (not publishable)`);
  out.push('');
  const show = agg.perPlanted.filter((p) => opts.showHoldout || p.set === 'dev');
  if (show.length) {
    out.push('  Per planted bug' + (opts.showHoldout ? '' : ' (dev set; holdout only in the totals)') + ':');
    for (const p of show) out.push(`    ${`${p.caught}/${p.of}`.padEnd(5)} ${p.needs.padEnd(5)} ${p.case} (${p.file}:${p.line})`);
  }
  if (opts.verbose) {
    const list = (title, xs) => {
      if (!xs.length) return;
      out.push('', `  ${title}:`);
      for (const f of xs) out.push(`    ${f.case} run ${f.run}: ${f.file}:${f.line} [${f.severity}] ${f.title}`);
    };
    list('False alarms on clean changes', agg.clean.list.filter((f) => opts.showHoldout || res.cases[f.case]?.set === 'dev'));
    list('Extras on changes with a bug', agg.extrasOnBugs.filter((f) => opts.showHoldout || res.cases[f.case]?.set === 'dev'));
    list('Right place, other reason (check by hand)', agg.near.filter((f) => opts.showHoldout || res.cases[f.case]?.set === 'dev'));
  }
  return out.join('\n');
}

/** Per planted bug: gained or lost from `a` to `b`, group deltas, false alarm deltas, and warnings. */
export function compare(a, b) {
  const warnings = [];
  if (a.casesHash !== b.casesHash) warnings.push(`The cases differ (${a.casesHash} vs ${b.casesHash}): the comparison is not like for like.`);
  if ((a.models ?? []).join() !== (b.models ?? []).join()) warnings.push(`The models differ (${(a.models ?? []).join(', ') || a.model} vs ${(b.models ?? []).join(', ') || b.model}).`);
  const A = aggregate(a);
  const B = aggregate(b);
  const key = (p) => `${p.case} ${p.file}:${p.line}`;
  const am = new Map(A.perPlanted.map((p) => [key(p), p]));
  const changes = [];
  for (const p of B.perPlanted) {
    const q = am.get(key(p));
    if (!q) continue;
    const ra = q.of ? q.caught / q.of : 0;
    const rb = p.of ? p.caught / p.of : 0;
    if (ra !== rb) changes.push({ ...p, before: `${q.caught}/${q.of}`, after: `${p.caught}/${p.of}`, change: rb > ra ? 'gained' : 'lost' });
  }
  const groups = Object.fromEntries(GROUPS.map((g) => [g, { before: A.groups[g].hits, after: B.groups[g].hits, trials: [A.groups[g].trials, B.groups[g].trials] }]));
  return {
    warnings,
    groups,
    changes,
    clean: { before: A.clean, after: B.clean },
    killed: [A.killed, B.killed],
    removed: [A.removed, B.removed],
    tokens: [A.cost.review.input + A.cost.verify.input, B.cost.review.input + B.cost.verify.input],
    medianMs: [A.cost.medianMs, B.cost.medianMs],
  };
}

export function renderCompare(a, b, c) {
  const out = [`${a.label} → ${b.label}`];
  for (const w of c.warnings) out.push(`! ${w}`);
  for (const g of GROUPS) {
    const x = c.groups[g];
    if (!x.trials[0] && !x.trials[1]) continue;
    out.push(`  ${GROUP_LABEL[g].padEnd(40)} ${x.before} of ${x.trials[0]} → ${x.after} of ${x.trials[1]}`);
  }
  out.push(`  False alarms on clean changes          ${c.clean.before.falseAlarms} → ${c.clean.after.falseAlarms} (blocked ${c.clean.before.blocked} → ${c.clean.after.blocked}; twins ${c.clean.before.twins.falseAlarms} → ${c.clean.after.twins.falseAlarms})`);
  out.push(`  Second check dropped a planted bug     ${c.killed[0]} → ${c.killed[1]}; removed false alarms ${c.removed[0]} → ${c.removed[1]}`);
  out.push(`  Input tokens                           ${k(c.tokens[0])} → ${k(c.tokens[1])}; median per change ${(c.medianMs[0] / 1000).toFixed(1)} s → ${(c.medianMs[1] / 1000).toFixed(1)} s`);
  for (const p of c.changes) out.push(`    ${p.change.padEnd(6)} ${p.before} → ${p.after}  ${p.needs.padEnd(4)} ${p.case} (${p.file}:${p.line})`);
  return out.join('\n');
}

/** docs/benchmark.md, from the published results (newest first). Every number comes from those files. */
export function renderMarkdown(resultsList) {
  const when = (r) => r.finishedAt ?? r.date;
  const sorted = [...resultsList].sort((x, y) => when(y).localeCompare(when(x)) || x.label.localeCompare(y.label));
  const first = sorted[0];
  const n = first ? Object.keys(first.cases).length : 0;
  const bugs = first ? Object.values(first.cases).filter((c) => !c.clean && !c.demo).length : 0;
  const cleanN = first ? Object.values(first.cases).filter((c) => c.clean).length : 0;
  const out = [
    '# Benchmark',
    '',
    `${n} small changes written for this repo: ${bugs} with one planted logic bug, ${cleanN} clean, and the`,
    '`tollbar demo` project. tollbar reviews each one like any commit. We planted these bugs ourselves,',
    'so this shows what kind of thing tollbar catches with a given model, and how often it raises a false',
    'alarm on a clean change. It is small: read it as "about half" or "nearly all", not as a percentage.',
    'The number that matters for you is the one on your own history: `tollbar eval`.',
    '',
    'This file is generated from the raw results in [bench/results/](../bench/results/) (`npm run bench -- --md`).',
  ];
  if (sorted.length > 1) {
    // every run side by side, newest first; the details of each one follow
    const aggs = sorted.map((r) => aggregate(r));
    const cols = sorted.map((r) => `${r.label}<br>${r.models?.length ? r.models.join(', ') : r.model ?? r.provider}<br>tollbar ${r.tollbar} (${r.commit})`);
    const row = (name, f) => `| ${name} | ${aggs.map((a, i) => f(a, sorted[i])).join(' | ')} |`;
    out.push('', '## Summary', '', `| | ${cols.join(' | ')} |`, `|---|${cols.map(() => '---').join('|')}|`);
    for (const key of GROUPS) {
      if (!aggs[0].groups[key].planted) continue;
      out.push(row(`${GROUP_LABEL[key]} (${aggs[0].groups[key].planted})`, (a) => `${a.groups[key].hits} of ${a.groups[key].trials}`));
    }
    out.push(row('False alarms on clean changes', (a) => `${a.clean.falseAlarms} (${a.clean.blocked} blocking)`));
    out.push(row('Planted bugs the second check dropped', (a) => String(a.killed)));
    out.push(row('Input tokens', (a) => k(a.cost.review.input + a.cost.verify.input)));
    out.push(row('Seconds per change (median)', (a) => (a.cost.medianMs / 1000).toFixed(0)));
  }
  for (const r of sorted) {
    const a = aggregate(r);
    const g = a.groups;
    const c = a.clean;
    const model = `${r.provider}${r.model ? `, ${r.model}` : ''}${r.models?.length ? ` (${r.models.join(', ')})` : ''}`;
    out.push('', `## ${r.date} · tollbar ${r.tollbar} (${r.commit}) · ${model} · ${r.runs} runs`, '');
    if (r.note) out.push(r.note, '');
    out.push('| Planted bugs | Caught | In most runs |', '|---|---|---|');
    for (const key of GROUPS) {
      const x = g[key];
      if (!x.planted) continue;
      out.push(`| ${GROUP_LABEL[key]} (${x.planted}) | ${key === 'rule' ? `${x.hits} of ${x.trials}, no AI` : `${x.hits} of ${x.trials}`} | ${x.most} of ${x.planted} |`);
    }
    out.push('', `| Clean changes (${c.cases}, ${r.runs} runs each) | Result |`, '|---|---|');
    out.push(`| False alarms | ${c.falseAlarms}, in ${c.withAny} of ${c.reviews} reviews |`);
    out.push(`| Clean changes blocked (major or worse) | ${c.blocked} of ${c.reviews} |`);
    out.push(`| …of those, on the "same change, other helper" twins | ${c.twins.blocked} of ${c.twins.reviews} |`);
    out.push('', '| Second check | Result |', '|---|---|');
    out.push(`| Planted bugs the reviewer reported and it dropped | ${a.killed} |`);
    out.push(`| False alarms it removed | ${a.removed} |`);
    const calls = a.cost.review.calls + a.cost.verify.calls;
    out.push(
      '',
      `Cost: ${calls} AI calls, ${k(a.cost.review.input + a.cost.verify.input)} input and ${k(a.cost.review.output + a.cost.verify.output)} output tokens, ${(a.cost.medianMs / 1000).toFixed(0)} s per change (median)${r.wallMs ? `, ${Math.round(r.wallMs / 60000)} min in total` : ''}.` +
        (a.cost.usd ? ` API-equivalent cost reported by ${r.provider === 'claude-cli' ? 'Claude Code' : 'the provider'}: US$${a.cost.usd.toFixed(2)}${r.provider === 'claude-cli' ? ' (nothing is charged on a subscription)' : ''}.` : ''),
    );
    out.push(`Reproduce: \`git checkout ${r.commit} && npm ci && ${r.command}\``);
    out.push(`Raw results, every finding included: [bench/results/${r.file}](../bench/results/${r.file})`);
  }
  out.push(
    '',
    '## How it is scored',
    '',
    `A finding counts as catching a planted bug when it is in the same file, at most ${NEAR} lines away, and its text says`,
    'what the bug is about (each case has a short pattern for that, in its `case.json`). A finding in the right place',
    'for another reason is listed apart and counts neither way. Any finding on a clean change is a false alarm.',
    'Twins: 7 of the clean changes are the same change as a buggy one, next to a helper that makes it correct.',
    'Without reading the helper, a reviewer can\'t get both right.',
    '',
    '## What this doesn\'t show',
    '',
    '- The bugs were planted by the author, so they are the kind the author thought of.',
    `- ${bugs} buggy changes is few: two runs of the same model differ by a few bugs, which is why there are several runs and fractions instead of percentages.`,
    '- One model per table. A model name like "sonnet" points to newer models over time; each table says which one ran.',
    '',
  );
  return out.join('\n');
}
