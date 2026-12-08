export type Severity = 'critical' | 'major' | 'minor' | 'info';

export const SEVERITY_RANK: Record<Severity, number> = { critical: 3, major: 2, minor: 1, info: 0 };

export const SEVERITIES: Severity[] = ['critical', 'major', 'minor', 'info'];

export type Category =
  | 'security'
  | 'bug'
  | 'data'
  | 'performance'
  | 'maintainability'
  | 'deploy'
  | 'ai-slop'
  // What was asked vs. what changed (src/request.ts): never from the code review itself.
  | 'not-done'
  | 'unrequested';

/** What the code review may report. */
export const REVIEW_CATEGORIES: Category[] = ['security', 'bug', 'data', 'performance', 'maintainability', 'deploy', 'ai-slop'];

export const CATEGORIES: Category[] = [...REVIEW_CATEGORIES, 'not-done', 'unrequested'];

export interface Finding {
  /** Stable fingerprint, used for dedupe across runs. */
  id: string;
  source: 'rule' | 'ai';
  rule?: string;
  /** '' for a 'not-done' finding: it is about the request, not a file. */
  file: string;
  /** 0 when there is no line: a 'not-done' finding, or a deleted file. */
  line: number;
  severity: Severity;
  category: Category;
  title: string;
  /** Plain-language explanation for someone who may not read code well. */
  explanation: string;
  fix?: string;
  /** Replacement for the reported line, ready to apply as a GitHub suggestion. */
  suggestion?: string;
  evidence?: string;
  confidence?: number;
}

/** A line as it exists in the new version of the file. */
export interface NumberedLine {
  n: number;
  text: string;
}

export interface Hunk {
  header: string;
  newStart: number;
  /** Raw lines, each starting with '+', '-' or ' '. */
  lines: string[];
}

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface FileDiff {
  path: string;
  oldPath?: string;
  status: FileStatus;
  binary: boolean;
  hunks: Hunk[];
  added: NumberedLine[];
  removedCount: number;
}

/** What to review: a base commit and either a commit or the working tree. */
export interface Range {
  base: string;
  /** A commit, the working tree, or the index (what `git commit` would record now). */
  head: string | 'WORKTREE' | 'INDEX';
  label: string;
  includeUntracked: boolean;
  /** Something the person should know about how the range was chosen. */
  note?: string;
}

export interface LlmRequest {
  system: string;
  /** Part of the prompt that repeats across calls (project rules, learnings): cacheable where the provider supports it. */
  prefix?: string;
  prompt: string;
  schema: Record<string, unknown>;
}

export interface LlmResponse {
  data: unknown;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
}

export interface LlmDriver {
  name: string;
  complete(req: LlmRequest): Promise<LlmResponse>;
}
