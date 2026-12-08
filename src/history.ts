import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitDir } from './git.ts';
import type { ReviewResult } from './review.ts';
import type { Finding } from './types.ts';

/** One line per review in .git/tollbar/history.jsonl: local to the clone, never committed. */
export interface HistoryEntry {
  at: string;
  source: 'cli' | 'hook' | 'pre-push' | 'pre-commit';
  range: string;
  files: number;
  added: number;
  ai: string | null;
  calls: number;
  costUsd: number;
  durationMs: number;
  light: ReviewResult['light'];
  blocked: boolean;
  /** Whether what was asked was compared with the change (no conversation text is kept). */
  request?: { source: string; status: string; why?: string };
  findings: Array<Pick<Finding, 'id' | 'file' | 'line' | 'severity' | 'category' | 'source' | 'rule' | 'title' | 'evidence'>>;
}

export function historyPath(root: string): string {
  return join(gitDir(root), 'tollbar', 'history.jsonl');
}

export function appendHistory(r: ReviewResult, source: HistoryEntry['source']): void {
  try {
    const p = historyPath(r.root);
    mkdirSync(dirname(p), { recursive: true });
    const entry: HistoryEntry = {
      at: new Date().toISOString(),
      source,
      range: r.range.label,
      files: r.files.length,
      added: r.added,
      ai: r.ai,
      calls: r.calls,
      costUsd: r.costUsd,
      durationMs: r.durationMs,
      light: r.light,
      blocked: r.blocked,
      ...(r.request ? { request: { source: r.request.source, status: r.request.status, ...(r.request.why ? { why: r.request.why.slice(0, 120) } : {}) } } : {}),
      findings: [...r.findings, ...r.hidden].map(({ id, file, line, severity, category, source: s, rule, title, evidence }) => ({
        id, file, line, severity, category, source: s, rule, title, evidence,
      })),
    };
    appendFileSync(p, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // history is a nice-to-have; never break a review over it
  }
}

export function readHistory(root: string): HistoryEntry[] {
  const p = historyPath(root);
  if (!existsSync(p)) return [];
  const out: HistoryEntry[] = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as HistoryEntry);
    } catch {
      // a half-written line (interrupted run): skip it
    }
  }
  return out;
}
