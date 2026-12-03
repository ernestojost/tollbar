import { isCode } from './context.ts';
import { git, repoRoot } from './git.ts';
import { review } from './review.ts';
import type { Finding, Severity } from './types.ts';
import { sevLabel } from './report.ts';
import { t } from './i18n.ts';

/**
 * Recall against the repo's own history (SZZ-style): for each "fix" commit, find the commit that
 * introduced the lines it changed (git blame on the parent), review that commit as if it were new,
 * and check whether tollbar flagged those lines.
 */

const FIX_GREP = '(^|[^a-z])(fix|fixes|fixed|bug|bugfix|hotfix|revert|arregl|corrig|soluciona)';
const TOLERANCE = 3;
const MAX_INTRO_LINES = 3000;

export interface EvalCase {
  fix: string;
  subject: string;
  intro?: string;
  file?: string;
  lines?: number[];
  status: 'caught' | 'missed' | 'skipped';
  why?: string;
  finding?: Pick<Finding, 'title' | 'line' | 'source' | 'severity'>;
}

export interface EvalResult {
  cases: EvalCase[];
  caught: number;
  evaluated: number;
  costUsd: number;
  calls: number;
}

interface Target {
  oldPath: string;
  lines: number[];
}

/** Old-side line numbers the fix touched, per file (pure insertions use the line before them). */
function touchedLines(root: string, fix: string): Target[] {
  const out = git(root, ['-c', 'core.quotepath=off', 'diff', '--no-color', '-U0', '--find-renames', `${fix}~1`, fix], true);
  const targets: Target[] = [];
  let cur: Target | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('--- ')) {
      const p = line.slice(4).trim();
      cur = p === '/dev/null' ? null : { oldPath: p.replace(/^a\//, ''), lines: [] };
      if (cur && isCode(cur.oldPath)) targets.push(cur);
      else cur = null;
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (m && cur) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count === 0) {
        if (start > 0) cur.lines.push(start);
      } else for (let i = 0; i < Math.min(count, 40); i++) cur.lines.push(start + i);
    }
  }
  return targets.filter((t) => t.lines.length);
}

/** Who wrote those lines: commit -> {path in that commit, line numbers in that commit}. */
function blame(root: string, fix: string, t: Target): Map<string, { path: string; lines: number[] }> {
  const byCommit = new Map<string, { path: string; lines: number[] }>();
  const sorted = [...new Set(t.lines)].sort((a, b) => a - b);
  const args = ['blame', '--porcelain', ...sorted.flatMap((l) => ['-L', `${l},${l}`]), `${fix}~1`, '--', t.oldPath];
  const out = git(root, args, true);
  let sha = '';
  let orig = 0;
  const filenames = new Map<string, string>();
  for (const line of out.split('\n')) {
    const h = /^([0-9a-f]{40}) (\d+) \d+/.exec(line);
    if (h) {
      sha = h[1];
      orig = Number(h[2]);
      continue;
    }
    if (line.startsWith('filename ')) filenames.set(sha, line.slice(9));
    if (line.startsWith('\t') && sha) {
      const e = byCommit.get(sha) ?? { path: '', lines: [] };
      e.lines.push(orig);
      byCommit.set(sha, e);
    }
  }
  for (const [s, e] of byCommit) e.path = filenames.get(s) ?? t.oldPath;
  return byCommit;
}

export interface EvalOptions {
  cwd: string;
  limit: number;
  ai: boolean;
  model?: string;
  onProgress?: (m: string) => void;
}

export async function runEval(opts: EvalOptions): Promise<EvalResult> {
  const root = repoRoot(opts.cwd);
  const progress = opts.onProgress ?? (() => {});
  const log = git(root, ['log', '--no-merges', '-i', '-E', `--grep=${FIX_GREP}`, '--format=%H%x09%s', '-n', String(opts.limit * 4)], true)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [sha, ...rest] = l.split('\t');
      return { sha, subject: rest.join('\t') };
    });

  const cases: EvalCase[] = [];
  const result: EvalResult = { cases, caught: 0, evaluated: 0, costUsd: 0, calls: 0 };
  const reviewed = new Map<string, Finding[]>();

  for (const { sha, subject } of log) {
    if (result.evaluated >= opts.limit) break;
    const c: EvalCase = { fix: sha.slice(0, 7), subject, status: 'skipped' };
    const targets = touchedLines(root, sha);
    if (!targets.length) {
      c.why = t('no toca código', "doesn't touch code");
      cases.push(c);
      continue;
    }
    // the introducing commit that wrote most of the fixed lines
    let best: { intro: string; path: string; lines: number[] } | null = null;
    for (const t of targets) {
      for (const [intro, e] of blame(root, sha, t)) {
        if (!best || e.lines.length > best.lines.length) best = { intro, ...e };
      }
    }
    if (!best) {
      c.why = t('git blame no encontró el origen', "git blame couldn't find the origin");
      cases.push(c);
      continue;
    }
    c.intro = best.intro.slice(0, 7);
    c.file = best.path;
    c.lines = [...new Set(best.lines)].sort((a, b) => a - b);
    const parent = git(root, ['rev-parse', '--verify', '-q', `${best.intro}~1`], true).trim();
    const added = Number(git(root, ['diff', '--shortstat', parent || '4b825dc642cb6eb9a060e54bf8d69288fbee4904', best.intro], true).match(/(\d+) insertion/)?.[1] ?? 0);
    if (!parent || added > MAX_INTRO_LINES) {
      c.why = !parent ? t('el bug vino en el primer commit del repo', 'the bug came in the first commit of the repo') : t(`el commit que lo introdujo es enorme (+${added} líneas)`, `the commit that introduced it is huge (+${added} lines)`);
      cases.push(c);
      continue;
    }

    let findings = reviewed.get(best.intro);
    if (!findings) {
      progress(t(`Revisando ${c.intro} (introdujo lo que arregló ${c.fix}: "${subject.slice(0, 60)}")…`, `Reviewing ${c.intro} (it introduced what ${c.fix} fixed: "${subject.slice(0, 60)}")…`));
      const r = await review({ cwd: root, commit: best.intro, ai: opts.ai, model: opts.model, maxFindings: 50, minSeverity: 'minor' });
      result.costUsd += r.costUsd;
      result.calls += r.calls;
      findings = [...r.findings, ...r.hidden];
      reviewed.set(best.intro, findings);
    }
    result.evaluated++;
    const hit = findings.find((f) => f.file === best!.path && c.lines!.some((l) => Math.abs(l - f.line) <= TOLERANCE));
    if (hit) {
      c.status = 'caught';
      c.finding = { title: hit.title, line: hit.line, source: hit.source, severity: hit.severity };
      result.caught++;
    } else c.status = 'missed';
    cases.push(c);
  }
  return result;
}

export function renderEval(r: EvalResult, ai: boolean): string {
  const out: string[] = [];
  out.push(t(`tollbar eval · bugs reales de este repo (commits "fix") · ${ai ? 'reglas + IA' : 'solo reglas'}`, `tollbar eval · real bugs from this repo ("fix" commits) · ${ai ? 'rules + AI' : 'rules only'}`));
  out.push('');
  for (const c of r.cases) {
    const mark = c.status === 'caught' ? '✔' : c.status === 'missed' ? '✘' : '·';
    out.push(`${mark} ${c.fix} "${c.subject.slice(0, 70)}"`);
    if (c.status === 'skipped') out.push(t(`    omitido: ${c.why}`, `    skipped: ${c.why}`));
    else {
      out.push(t(`    lo introdujo ${c.intro} en ${c.file}:${c.lines!.slice(0, 6).join(',')}${c.lines!.length > 6 ? '…' : ''}`, `    introduced by ${c.intro} in ${c.file}:${c.lines!.slice(0, 6).join(',')}${c.lines!.length > 6 ? '…' : ''}`));
      if (c.finding) out.push(t(`    tollbar lo marcó: [${sevLabel(c.finding.severity as Severity)}] ${c.finding.title} (${c.finding.source === 'rule' ? 'regla' : 'IA'}, línea ${c.finding.line})`, `    tollbar flagged it: [${sevLabel(c.finding.severity as Severity)}] ${c.finding.title} (${c.finding.source === 'rule' ? 'rule' : 'AI'}, line ${c.finding.line})`));
      else out.push(t('    tollbar no marcó nada en esas líneas', '    tollbar flagged nothing on those lines'));
    }
  }
  out.push('');
  out.push(
    r.evaluated
      ? t(`Recall: ${r.caught}/${r.evaluated} (${Math.round((r.caught / r.evaluated) * 100)}%) · ${r.calls} llamadas a la IA · costo ~US$${r.costUsd.toFixed(2)}`, `Recall: ${r.caught}/${r.evaluated} (${Math.round((r.caught / r.evaluated) * 100)}%) · ${r.calls} AI calls · cost ~US$${r.costUsd.toFixed(2)}`)
      : t('No hubo casos evaluables (hacen falta commits "fix" que toquen código).', 'No cases to evaluate (it needs "fix" commits that touch code).'),
  );
  out.push(t('Ojo: muchos "fix" arreglan cosas que ningún review puede ver (textos, diseño, datos). Mirá los ✘ uno por uno antes de sacar conclusiones.', 'Careful: many "fix" commits fix things no review can see (copy, design, data). Read the ✘ one by one before drawing conclusions.'));
  return out.join('\n');
}
