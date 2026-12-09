import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { review, type ReviewResult } from './review.ts';
import { headline, paint, sevColor, sevLabel, shownLight } from './report.ts';
import { SEVERITY_RANK, type Finding } from './types.ts';
import { lang, t } from './i18n.ts';

/**
 * `tollbar demo`: the "look what it catches" moment without touching the person's own repos.
 * Builds the sample shop from examples/demo in a temporary folder (two commits: the project, then an
 * agent's change with 13 planted problems), reviews that change like any other, and scores the result
 * against examples/demo/planted.json.
 */

/** examples/demo, shipped in the npm package next to src/ and dist/. */
export function demoSource(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'demo');
}

export interface Planted {
  file: string;
  line: number;
  /** Which part of tollbar is expected to catch it: the rules, or only an AI. */
  by: 'rule' | 'ai';
  what: string;
  es?: string;
}

export interface PlantedResult extends Planted {
  /** What tollbar reported for it (a rule's finding when there is one). */
  found?: Finding;
  foundBy?: 'rule' | 'ai';
}

export interface DemoOptions {
  ai: boolean;
  model?: string;
  checkRegistry?: boolean;
  /** Leave the sample project on disk to look around (tollbar review --commit HEAD in it). */
  keep?: boolean;
  /** After the rules ran and before the AI starts (it can take a while). */
  onRules?: (rules: ReviewResult, planted: PlantedResult[], aiNext: boolean) => void;
  onProgress?: (msg: string) => void;
}

export interface DemoResult {
  dir: string;
  kept: boolean;
  planted: PlantedResult[];
  /** What it flagged that wasn't planted: may well be fair, it is shown as is. */
  extra: Finding[];
  /** The rules-only pass, timed on its own. */
  rules: ReviewResult;
  /** The full review (with the AI when there is one). */
  result: ReviewResult;
}

/** A finding this many lines away from a planted problem, in the same file, counts as catching it. */
const NEAR = 3;

export function copyTree(from: string, to: string, fakeKey: string): void {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    // dot-env is stored under another name so scanners of this repo and the npm package leave it alone
    const name = e.name.startsWith('dot-') ? `.${e.name.slice(4)}` : e.name;
    if (e.isDirectory()) copyTree(join(from, e.name), join(to, name), fakeKey);
    else writeFileSync(join(to, name), readFileSync(join(from, e.name), 'utf8').replaceAll('{{FAKE_STRIPE_KEY}}', fakeKey), 'utf8');
  }
}

export function commitAll(dir: string, message: string): void {
  const run = (args: string[]) =>
    execFileSync(
      'git',
      [
        // the person's own hooks, signing and line-ending settings stay out of this throwaway repo
        '-c', `core.hooksPath=${join(dir, '.git', 'no-hooks')}`,
        '-c', 'commit.gpgsign=false',
        '-c', 'core.autocrlf=false',
        '-c', 'user.name=tollbar demo',
        '-c', 'user.email=demo@tollbar.invalid',
        ...args,
      ],
      { cwd: dir, stdio: 'ignore' },
    );
  run(['add', '-A']);
  run(['commit', '-q', '--no-verify', '-m', message]);
}

/** The planted problems, with the line each one ended up on. */
function loadPlanted(source: string, dir: string): Planted[] {
  const raw = JSON.parse(readFileSync(join(source, 'planted.json'), 'utf8')) as Array<Omit<Planted, 'line'> & { match: string }>;
  return raw.map(({ match, ...p }) => {
    const lines = readFileSync(join(dir, p.file), 'utf8').split('\n');
    const i = lines.findIndex((l) => l.includes(match));
    if (i < 0) throw new Error(`examples/demo: "${match}" not found in ${p.file}`);
    return { ...p, line: i + 1 };
  });
}

/** Matches findings to the planted problems: each finding goes to the nearest one in its file. */
export function score(planted: Planted[], r: ReviewResult): { planted: PlantedResult[]; extra: Finding[] } {
  const hits = new Map<number, Finding[]>();
  const extra: Finding[] = [];
  for (const f of [...r.findings, ...r.hidden]) {
    let best = -1;
    let dist = Infinity;
    planted.forEach((p, i) => {
      const d = Math.abs(p.line - f.line);
      if (p.file === f.file && d <= NEAR && d < dist) {
        best = i;
        dist = d;
      }
    });
    if (best < 0) extra.push(f);
    else hits.set(best, [...(hits.get(best) ?? []), f]);
  }
  return {
    planted: planted.map((p, i) => {
      const fs = (hits.get(i) ?? []).sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
      const found = fs.find((f) => f.source === 'rule') ?? fs[0];
      return { ...p, found, foundBy: found ? (found.source === 'rule' ? 'rule' : 'ai') : undefined };
    }),
    extra,
  };
}

export async function runDemo(opts: DemoOptions): Promise<DemoResult> {
  const source = demoSource();
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-demo-'));
  let kept = false;
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    const fakeKey = `demo${randomBytes(10).toString('hex')}`;
    copyTree(join(source, 'base'), dir, fakeKey);
    commitAll(dir, 'Little shop: products and login');
    copyTree(join(source, 'change'), dir, fakeKey);
    commitAll(dir, 'Add password reset, order pages, coupons and checkout');
    const planted = loadPlanted(source, dir);

    const common = { cwd: dir, commit: 'HEAD', gate: 'major' as const, maxFindings: 100, minSeverity: 'info' as const, model: opts.model, checkRegistry: opts.checkRegistry };
    const rules = await review({ ...common, ai: false });
    const aiNext = opts.ai && rules.config.ai.provider !== 'none';
    opts.onRules?.(rules, score(planted, rules).planted, aiNext);
    const result = aiNext ? await review({ ...common, ai: true, onProgress: opts.onProgress }) : rules;
    kept = Boolean(opts.keep);
    return { dir, kept, ...score(planted, result), rules, result };
  } finally {
    if (!kept) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function what(p: Planted): string {
  return lang() === 'es' && p.es ? p.es : p.what;
}

function fit(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n);
}

/** "claude-cli, sonnet": which AI, in a few words. */
function aiName(r: ReviewResult): string {
  return r.config.ai.model ? `${r.config.ai.provider}, ${r.config.ai.model}` : r.config.ai.provider;
}

function secs(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/** The line shown while the AI works: what the rules already caught. */
export function rulesLine(rules: ReviewResult, planted: PlantedResult[], aiNext: boolean): string {
  const n = planted.filter((p) => p.found).length;
  const base = t(`Reglas: ${n} de ${planted.length} en ${secs(rules.durationMs)}.`, `Rules: ${n} of ${planted.length} in ${secs(rules.durationMs)}.`);
  if (!aiNext) return base;
  return `${base} ${t(`Ahora tu IA (${aiName(rules)}) lee el cambio buscando errores de lógica...`, `Now your AI (${aiName(rules)}) reads the change for logic bugs...`)}`;
}

export function demoIntro(): string[] {
  return [
    t(
      'Proyecto de ejemplo: una tienda chica, a la que un agente de IA le agregó pedidos, cupones y cobro.',
      'Sample project: a small shop where an AI agent just added password reset, orders and coupons.',
    ),
    t('Hay 13 problemas plantados en ese cambio. Lo reviso como a cualquier commit...', '13 problems are planted in that change. Reviewing it like any other commit...'),
    t('(en una carpeta temporal: tus repos no se tocan)', "(in a temporary folder: your repos aren't touched)"),
  ];
}

export function renderDemo(d: DemoResult, color: boolean): string {
  const p = paint(color);
  const r = d.result;
  const out: string[] = [];
  const h = headline(r);
  out.push('', `${p.badge(shownLight(r), h.label)} ${p.bold(h.text)}`, '');

  const row = (sev: string, paintSev: (s: string) => string, title: string, loc: string, by: string) =>
    `  ${paintSev(fit(sev, 10))}${fit(title, 56)}  ${p.dim(fit(loc, 21))} ${p.dim(by)}`;
  const caught = d.planted.filter((x) => x.found).sort((a, b) => SEVERITY_RANK[b.found!.severity] - SEVERITY_RANK[a.found!.severity]);
  for (const x of caught) {
    const f = x.found!;
    out.push(row(sevLabel(f.severity), sevColor(p, f.severity), f.title, `${f.file}:${f.line}`, x.foundBy === 'rule' ? t('regla', 'rule') : t('IA', 'AI')));
  }
  const aiRan = r.aiStatus === 'ran' || r.aiStatus === 'partial';
  const missed = d.planted.filter((x) => !x.found);
  const needsAi = aiRan ? [] : missed.filter((x) => x.by === 'ai');
  const notSeen = missed.filter((x) => !needsAi.includes(x));
  for (const x of notSeen) out.push(row(t('NO VISTO', 'MISSED'), p.yellow, what(x), `${x.file}:${x.line}`, x.by === 'ai' ? t('IA', 'AI') : t('regla', 'rule')));
  for (const x of needsAi) out.push(row(t('FALTA IA', 'NEEDS AI'), p.dim, what(x), `${x.file}:${x.line}`, ''));
  if (d.extra.length) {
    out.push('', p.dim(t('También marcó (no estaba plantado, puede tener razón):', 'Also flagged (not planted, may well be fair):')));
    for (const f of d.extra) out.push(row(sevLabel(f.severity), sevColor(p, f.severity), f.title, `${f.file}:${f.line}`, f.source === 'rule' ? t('regla', 'rule') : t('IA', 'AI')));
  }

  out.push('');
  const total = d.planted.length;
  const byRule = d.planted.filter((x) => x.foundBy === 'rule').length;
  const byAi = d.planted.filter((x) => x.foundBy === 'ai').length;
  const rulesTime = secs(d.rules.durationMs);
  if (aiRan) {
    out.push(
      p.bold(
        t(
          `Encontró ${byRule + byAi} de ${total}: ${byRule} por reglas en ${rulesTime}, ${byAi} por tu IA en ${secs(r.durationMs)} (${aiName(r)}).`,
          `Caught ${byRule + byAi} of ${total}: ${byRule} by rules in ${rulesTime}, ${byAi} by your AI in ${secs(r.durationMs)} (${aiName(r)}).`,
        ),
      ),
    );
  } else {
    out.push(p.bold(t(`Encontró ${byRule} de ${total}, solo con reglas, en ${rulesTime}.`, `Caught ${byRule} of ${total} with rules only, in ${rulesTime}.`)));
    if (r.aiStatus === 'failed' || r.aiStatus === 'budget') {
      const why = r.aiErrors[0]?.trim().replace(/\.$/, '') ?? t('tope mensual alcanzado', 'monthly cap reached');
      out.push(p.yellow(t(`Tu IA no respondió (${why}).`, `Your AI didn't answer (${why}).`)));
    }
    if (needsAi.length) {
      out.push(
        t(
          `Los otros ${needsAi.length} son errores de lógica: solo una IA los ve. Conectá la tuya con tollbar setup (Claude Code, Codex, Gemini, Ollama o una API key) y corré tollbar demo de nuevo.`,
          `The other ${needsAi.length} are logic bugs: only an AI sees those. Connect yours with tollbar setup (Claude Code, Codex, Gemini, Ollama or an API key) and run tollbar demo again.`,
        ),
      );
    }
  }
  out.push(p.dim(t('Estos bugs los plantamos nosotros. El número que importa es el de tus propios commits: tollbar eval', 'We planted these bugs ourselves. The number that matters is on your own commits: tollbar eval')));
  out.push('');
  if (d.kept) {
    out.push(t(`El proyecto de ejemplo quedó en ${d.dir}`, `The sample project stays in ${d.dir}`));
    out.push(t('  El informe completo, con explicaciones y arreglos: cd ahí && tollbar review --commit HEAD', '  The full report, with explanations and fixes: cd there && tollbar review --commit HEAD'));
  }
  out.push(p.bold(t('Ahora en tu proyecto: cd tu-proyecto && tollbar review', 'Your turn: cd your-project && tollbar review')));
  return out.join('\n');
}

export function demoJson(d: DemoResult): string {
  const r = d.result;
  return JSON.stringify(
    {
      dir: d.kept ? d.dir : undefined,
      total: d.planted.length,
      caught: d.planted.filter((x) => x.found).length,
      byRules: d.planted.filter((x) => x.foundBy === 'rule').length,
      byAi: d.planted.filter((x) => x.foundBy === 'ai').length,
      ai: r.ai,
      aiStatus: r.aiStatus,
      rulesMs: d.rules.durationMs,
      durationMs: r.durationMs,
      planted: d.planted.map((x) => ({
        file: x.file,
        line: x.line,
        by: x.by,
        what: x.what,
        found: x.found ? { title: x.found.title, severity: x.found.severity, source: x.found.source, rule: x.found.rule, line: x.found.line } : null,
      })),
      extra: d.extra.map((f) => ({ file: f.file, line: f.line, title: f.title, severity: f.severity, source: f.source, rule: f.rule })),
    },
    null,
    2,
  );
}
