import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { repoRoot } from './git.ts';
import { readHistory, type HistoryEntry } from './history.ts';
import { isSuppressed, loadLearnings } from './learnings.ts';
import type { Finding } from './types.ts';
import { t } from './i18n.ts';

export type Outcome = 'fixed' | 'false-alarm' | 'open' | 'unknown';

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * What happened to a finding, judged from the current files: if the flagged code is gone it was
 * (most likely) fixed; if it is in the learnings it was a false alarm; if it is still there it is open.
 */
export function outcomeOf(f: HistoryEntry['findings'][number], root: string, learned: ReturnType<typeof loadLearnings>): Outcome {
  if (isSuppressed(f as Finding, learned)) return 'false-alarm';
  // "Asked for and not done" has no file to look at: only a false-alarm mark says anything about it.
  if (f.category === 'not-done') return 'unknown';
  const path = join(root, f.file);
  if (!existsSync(path)) return 'fixed';
  const ev = (f.evidence ?? '').replace(/…$/, '');
  if (!ev || ev === f.file) return f.rule === 'sensitive-file' ? 'open' : 'unknown';
  let content: string;
  try {
    content = norm(readFileSync(path, 'utf8'));
  } catch {
    return 'unknown';
  }
  const parts = ev.split('[REDACTED]').map(norm).filter((p) => p.length >= 4);
  if (!parts.length) return 'unknown';
  return parts.every((p) => content.includes(p)) ? 'open' : 'fixed';
}

export interface Stats {
  reviews: number;
  withAi: number;
  hookReviews: number;
  blocked: number;
  costUsd: number;
  avgSeconds: number;
  unique: number;
  outcomes: Record<Outcome, number>;
  bySource: Record<'rule' | 'ai', Record<Outcome, number>>;
  topRules: Array<{ rule: string; count: number; falseAlarms: number }>;
  /** What was asked vs. what changed: how many comparisons ran, and what came of each kind of finding. */
  request: { checks: number; notDone: Record<Outcome, number>; unrequested: Record<Outcome, number> };
  first?: string;
  last?: string;
}

const empty = (): Record<Outcome, number> => ({ fixed: 0, 'false-alarm': 0, open: 0, unknown: 0 });

export function computeStats(cwd: string): Stats {
  const root = repoRoot(cwd);
  const history = readHistory(root);
  const learned = loadLearnings(root, loadConfig(root).learningsFile);
  const latest = new Map<string, HistoryEntry['findings'][number]>();
  for (const e of history) for (const f of e.findings) latest.set(f.id, f);

  const outcomes = empty();
  const bySource = { rule: empty(), ai: empty() };
  const rules = new Map<string, { count: number; falseAlarms: number }>();
  const request = { checks: history.filter((e) => e.request?.status === 'checked').length, notDone: empty(), unrequested: empty() };
  for (const f of latest.values()) {
    const o = outcomeOf(f, root, learned);
    outcomes[o]++;
    bySource[f.source][o]++;
    if (f.category === 'not-done') request.notDone[o]++;
    if (f.category === 'unrequested') request.unrequested[o]++;
    if (f.rule) {
      const r = rules.get(f.rule) ?? { count: 0, falseAlarms: 0 };
      r.count++;
      if (o === 'false-alarm') r.falseAlarms++;
      rules.set(f.rule, r);
    }
  }
  const withAi = history.filter((e) => e.ai);
  return {
    reviews: history.length,
    withAi: withAi.length,
    hookReviews: history.filter((e) => e.source === 'hook').length,
    blocked: history.filter((e) => e.blocked).length,
    costUsd: history.reduce((s, e) => s + (e.costUsd ?? 0), 0),
    avgSeconds: history.length ? history.reduce((s, e) => s + e.durationMs, 0) / history.length / 1000 : 0,
    unique: latest.size,
    outcomes,
    bySource,
    topRules: [...rules.entries()].map(([rule, v]) => ({ rule, ...v })).sort((a, b) => b.count - a.count).slice(0, 8),
    request,
    first: history[0]?.at,
    last: history.at(-1)?.at,
  };
}

function pct(a: number, b: number): string {
  return b ? `${Math.round((a / b) * 100)}%` : '—';
}

export function renderStats(s: Stats): string {
  if (!s.reviews) return t('Todavía no hay revisiones en este repo. Corré "tollbar review" y volvé.', 'No reviews in this repo yet. Run "tollbar review" and come back.');
  const out: string[] = [];
  out.push(t(`tollbar stats · ${s.reviews} revisiones (${s.first?.slice(0, 10)} a ${s.last?.slice(0, 10)})`, `tollbar stats · ${s.reviews} reviews (${s.first?.slice(0, 10)} to ${s.last?.slice(0, 10)})`));
  out.push('');
  out.push(t(`Con IA: ${s.withAi} · desde el hook de Claude Code: ${s.hookReviews} · bloquearon: ${s.blocked}`, `With AI: ${s.withAi} · from the Claude Code hook: ${s.hookReviews} · blocked: ${s.blocked}`));
  out.push(t(`Tiempo promedio: ${s.avgSeconds.toFixed(1)} s · costo total informado: US$${s.costUsd.toFixed(2)}`, `Average time: ${s.avgSeconds.toFixed(1)} s · total reported cost: US$${s.costUsd.toFixed(2)}`));
  out.push('');
  const o = s.outcomes;
  const judged = o.fixed + o['false-alarm'];
  out.push(t(`${s.unique} hallazgos distintos:`, `${s.unique} distinct findings:`));
  out.push(t(`  arreglados (la línea marcada ya no está): ${o.fixed}`, `  fixed (the flagged line is gone):        ${o.fixed}`));
  out.push(t(`  falsas alarmas (en learnings.md):         ${o['false-alarm']}`, `  false alarms (in learnings.md):           ${o['false-alarm']}`));
  out.push(t(`  siguen ahí:                               ${o.open}`, `  still there:                              ${o.open}`));
  if (o.unknown) out.push(t(`  sin datos para saber:                     ${o.unknown}`, `  not enough data to tell:                  ${o.unknown}`));
  out.push('');
  out.push(t(`Aceptación (arreglados / arreglados + falsas alarmas): ${pct(o.fixed, judged)}  — meta: más de 50%`, `Acceptance (fixed / fixed + false alarms): ${pct(o.fixed, judged)}  — goal: over 50%`));
  for (const src of ['rule', 'ai'] as const) {
    const b = s.bySource[src];
    const n = b.fixed + b['false-alarm'] + b.open + b.unknown;
    if (n) out.push(t(`  ${src === 'rule' ? 'reglas' : 'IA    '}: ${pct(b.fixed, b.fixed + b['false-alarm'])} de ${n} hallazgos`, `  ${src === 'rule' ? 'rules' : 'AI   '}: ${pct(b.fixed, b.fixed + b['false-alarm'])} of ${n} findings`));
  }
  const rq = s.request;
  if (rq && rq.checks) {
    const total = (x: Record<Outcome, number>) => x.fixed + x['false-alarm'] + x.open + x.unknown;
    out.push(
      '',
      t(
        `Lo pedido contra lo hecho: ${rq.checks} ${rq.checks === 1 ? 'comparación' : 'comparaciones'} · pedido sin hacer: ${total(rq.notDone)} (${rq.notDone['false-alarm']} falsas alarmas) · no pedido: ${total(rq.unrequested)} (${rq.unrequested['false-alarm']} falsas alarmas)`,
        `Asked vs. changed: ${rq.checks} ${rq.checks === 1 ? 'comparison' : 'comparisons'} · asked, not done: ${total(rq.notDone)} (${rq.notDone['false-alarm']} false alarms) · not asked for: ${total(rq.unrequested)} (${rq.unrequested['false-alarm']} false alarms)`,
      ),
    );
  }
  if (s.topRules.length) {
    out.push('', t('Reglas que más saltan:', 'Rules that fire most:'));
    for (const r of s.topRules) out.push(`  ${r.rule.padEnd(26)} ${String(r.count).padStart(3)}${r.falseAlarms ? `  (${r.falseAlarms} ${r.falseAlarms === 1 ? t('falsa alarma', 'false alarm') : t('falsas alarmas', 'false alarms')})` : ''}`);
  }
  return out.join('\n');
}
