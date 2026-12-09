import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Range } from './types.ts';
import { t } from './i18n.ts';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
export const DEPLOY_REF = 'refs/tollbar/last-deploy';

export function git(cwd: string, args: string[], allowFail = false): string {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFail) return '';
    const e = err as { stderr?: string; message: string };
    throw new Error(t(`git ${args.join(' ')} falló: ${(e.stderr || e.message).trim()}`, `git ${args.join(' ')} failed: ${(e.stderr || e.message).trim()}`));
  }
}

export function repoRoot(cwd: string): string {
  const out = git(cwd, ['rev-parse', '--show-toplevel'], true).trim();
  if (!out) throw new Error(t('No estás dentro de un repositorio git.', 'Not inside a git repository.'));
  return out;
}

export function verify(root: string, ref: string): string {
  return git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], true).trim();
}

function shortSha(root: string, sha: string): string {
  return git(root, ['rev-parse', '--short', sha], true).trim() || sha.slice(0, 7);
}

export interface RangeOptions {
  base?: string;
  /** With `base`: review up to this commit instead of HEAD (used in CI, where the checkout may differ). */
  head?: string;
  /** Label to show instead of the default one. */
  label?: string;
  commit?: string;
  uncommitted?: boolean;
  /** Only what is staged for the next commit (the pre-commit hook). */
  staged?: boolean;
  /** Everything from this commit to the working tree: commits on top of it plus what is uncommitted. */
  since?: string;
  sinceDeploy?: boolean;
  /** Review every tracked file as if it were new (audit of an inherited project). */
  all?: boolean;
}

export function resolveRange(root: string, opts: RangeOptions): Range {
  if (opts.all) {
    const head = verify(root, 'HEAD');
    if (!head) throw new Error(t('El repositorio no tiene commits todavía.', 'The repository has no commits yet.'));
    return { base: EMPTY_TREE, head: 'HEAD', label: t(`todo el proyecto (${shortSha(root, head)})`, `whole project (${shortSha(root, head)})`), includeUntracked: false };
  }
  if (opts.sinceDeploy) {
    const deployed = verify(root, DEPLOY_REF);
    if (!deployed) {
      const fallback = resolveRange(root, { ...opts, sinceDeploy: false });
      return {
        ...fallback,
        note: t('No hay ningún deploy marcado todavía: revisé el último cambio. Después de deployar corré "tollbar mark-deploy".', 'No deploy is marked yet: reviewed the latest change. After deploying, run "tollbar mark-deploy".'),
      };
    }
    const dirty = hasLocalChanges(root);
    return {
      base: deployed,
      head: dirty ? 'WORKTREE' : 'HEAD',
      label: t(`cambios desde el último deploy (${shortSha(root, deployed)})${dirty ? ' + sin commitear' : ''}`, `changes since the last deploy (${shortSha(root, deployed)})${dirty ? ' + uncommitted' : ''}`),
      includeUntracked: dirty,
    };
  }
  if (opts.commit) {
    const sha = verify(root, opts.commit);
    if (!sha) throw new Error(t(`No encuentro el commit ${opts.commit}`, `Commit not found: ${opts.commit}`));
    const parent = verify(root, `${sha}~1`) || EMPTY_TREE;
    return { base: parent, head: sha, label: `commit ${shortSha(root, sha)}`, includeUntracked: false };
  }
  if (opts.since) {
    const sinceSha = verify(root, opts.since);
    if (!sinceSha) throw new Error(t(`No encuentro el commit ${opts.since}`, `Commit not found: ${opts.since}`));
    return { base: sinceSha, head: 'WORKTREE', label: opts.label ?? t(`cambios desde ${shortSha(root, sinceSha)}`, `changes since ${shortSha(root, sinceSha)}`), includeUntracked: true };
  }
  if (opts.base) {
    const baseSha = verify(root, opts.base);
    if (!baseSha) throw new Error(t(`No encuentro la rama o commit ${opts.base}`, `Branch or commit not found: ${opts.base}`));
    const headSha = opts.head ? verify(root, opts.head) : 'HEAD';
    if (!headSha) throw new Error(t(`No encuentro el commit ${opts.head}`, `Commit not found: ${opts.head}`));
    const mergeBase = git(root, ['merge-base', baseSha, headSha], true).trim() || baseSha;
    return { base: mergeBase, head: headSha, label: opts.label ?? t(`cambios contra ${opts.base}`, `changes against ${opts.base}`), includeUntracked: false };
  }
  if (opts.staged) {
    const head = verify(root, 'HEAD') || EMPTY_TREE;
    return { base: head, head: 'INDEX', label: t('lo que está en el stage', 'staged changes'), includeUntracked: false };
  }
  if (opts.uncommitted || hasLocalChanges(root)) {
    const head = verify(root, 'HEAD') || EMPTY_TREE;
    return { base: head, head: 'WORKTREE', label: t('cambios sin commitear', 'uncommitted changes'), includeUntracked: true };
  }
  const head = verify(root, 'HEAD');
  if (!head) throw new Error(t('El repositorio no tiene commits todavía.', 'The repository has no commits yet.'));
  const parent = verify(root, 'HEAD~1') || EMPTY_TREE;
  return { base: parent, head: 'HEAD', label: t(`último commit (${shortSha(root, head)})`, `last commit (${shortSha(root, head)})`), includeUntracked: false };
}

export function hasLocalChanges(root: string): boolean {
  return git(root, ['status', '--porcelain', '--untracked-files=normal'], true).trim().length > 0;
}

export function getDiff(root: string, range: Range): string {
  const common = ['diff', '--no-color', '--no-ext-diff', '-U3', '--find-renames'];
  if (range.head === 'WORKTREE') return git(root, [...common, range.base]);
  if (range.head === 'INDEX') return git(root, [...common, '--cached', range.base]);
  return git(root, [...common, range.base, range.head]);
}

export function untrackedFiles(root: string): string[] {
  return git(root, ['ls-files', '--others', '--exclude-standard'], true)
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Reads a file as it is in the reviewed version. Returns null if missing or binary. */
export function readFileAt(root: string, range: Range, path: string): string | null {
  try {
    let content: string;
    if (range.head === 'WORKTREE') {
      const full = join(root, path);
      if (!existsSync(full)) return null;
      content = readFileSync(full, 'utf8');
    } else {
      // ":path" is the staged version of the file
      content = git(root, ['show', `${range.head === 'INDEX' ? '' : range.head}:${path}`], true);
      if (!content) return null;
    }
    if (content.includes('\u0000')) return null;
    return content.replace(/\r\n/g, '\n');
  } catch {
    return null;
  }
}

export function commitMessages(root: string, range: Range): string {
  if (range.base === EMPTY_TREE) {
    return git(root, ['log', '-1', '--format=%s%n%b', range.head === 'WORKTREE' || range.head === 'INDEX' ? 'HEAD' : range.head], true).trim();
  }
  const head = range.head === 'WORKTREE' || range.head === 'INDEX' ? 'HEAD' : range.head;
  return git(root, ['log', '--format=- %s%n%b', '-n', '20', `${range.base}..${head}`], true).trim();
}

export interface GrepHit {
  file: string;
  line: number;
  text: string;
}

/** Whole-word search over tracked files of the current checkout. */
export function grepWord(root: string, word: string, limit: number): GrepHit[] {
  const out = git(root, ['grep', '-n', '-w', '-I', '--no-color', '-e', word, '--', '.', ':!*.min.js', ':!*.map', ':!*lock*'], true);
  const hits: GrepHit[] = [];
  for (const raw of out.split('\n')) {
    const m = /^(.+?):(\d+):(.*)$/.exec(raw);
    if (!m) continue;
    hits.push({ file: m[1], line: Number(m[2]), text: m[3].trim().slice(0, 200) });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * Lines that may define one of `names` (a function, method, class or a const holding a function), in
 * the reviewed version: one `git grep` for all of them. A loose filter: the caller confirms each line.
 */
export function grepDefinitions(root: string, range: Range, names: string[], limit = 2000): GrepHit[] {
  if (!names.length) return [];
  const alt = `(${names.map((n) => n.replaceAll('$', '\\$')).join('|')})`;
  const patterns = [
    `(^|[^A-Za-z0-9_$])(function\\*?|def|func|fn|class)[[:space:]]+&?${alt}([^A-Za-z0-9_$]|$)`,
    `(^|[^A-Za-z0-9_$])(const|let|var)[[:space:]]+${alt}[[:space:]]*(:[^=]+)?=`,
    `^[[:space:]]*((export|public|private|protected|static|async|override)[[:space:]]+)*${alt}[[:space:]]*(<[^>]*>)?\\([^;]*\\)[^;]*\\{[[:space:]]*$`,
    `${alt}[[:space:]]*[:=][[:space:]]*(async[[:space:]]*)?(function|\\()`,
  ];
  const at = range.head === 'WORKTREE' ? [] : range.head === 'INDEX' ? ['--cached'] : [range.head];
  const out = git(root, ['grep', '-n', '-I', '-E', '--no-color', ...patterns.flatMap((p) => ['-e', p]), ...at, '--', '.', ':!*.min.js', ':!*.map', ':!*lock*'], true);
  // with a commit, every line starts with "<commit>:"
  const prefix = at.length && at[0] !== '--cached' ? `${at[0]}:` : '';
  const hits: GrepHit[] = [];
  for (const raw of out.split('\n')) {
    const m = /^(.+?):(\d+):(.*)$/.exec(prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw);
    if (!m) continue;
    hits.push({ file: m[1], line: Number(m[2]), text: m[3] });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** Absolute path of the .git directory (works in worktrees too). */
export function gitDir(root: string): string {
  return git(root, ['rev-parse', '--absolute-git-dir']).trim();
}

export function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function changedFiles(root: string, from: string, to: string): string[] {
  return git(root, ['diff', '--name-only', '--find-renames', from, to], true)
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function markDeploy(root: string): string {
  const head = verify(root, 'HEAD');
  if (!head) throw new Error(t('El repositorio no tiene commits todavía.', 'The repository has no commits yet.'));
  git(root, ['update-ref', DEPLOY_REF, head]);
  return shortSha(root, head);
}
