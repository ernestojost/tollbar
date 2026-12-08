import { appendFileSync, readFileSync } from 'node:fs';
import { changedFiles, isAncestor, repoRoot } from './git.ts';
import { renderMarkdown, sevLabel } from './report.ts';
import { review, type ReviewOptions, type ReviewResult } from './review.ts';
import { loadConfig } from './config.ts';
import { appendEntry, findingEntry, IGNORE_REPLY } from './learnings.ts';
import type { FileDiff, Finding, Severity } from './types.ts';
import { t as tx } from './i18n.ts';

const SUMMARY_MARKER = '<!-- tollbar:summary';
const FP_RE = /<!-- tollbar:fp=([0-9a-f]{12}) -->/;
const SEV_ICON: Record<Severity, string> = { critical: '🔴', major: '🟠', minor: '🟡', info: '⚪' };

class GitHubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Ctx {
  api: string;
  graphqlUrl: string;
  token?: string;
  owner: string;
  repo: string;
  event: string;
  payload: any;
}

function context(): Ctx {
  const repository = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!repository || !eventPath) {
    throw new Error(tx('"tollbar github" corre dentro de GitHub Actions (faltan GITHUB_REPOSITORY / GITHUB_EVENT_PATH).', '"tollbar github" runs inside GitHub Actions (GITHUB_REPOSITORY / GITHUB_EVENT_PATH are missing).'));
  }
  const [owner, repo] = repository.split('/');
  const api = (process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/+$/, '');
  return {
    api,
    graphqlUrl: process.env.GITHUB_GRAPHQL_URL ?? `${api}/graphql`,
    token: process.env.GITHUB_TOKEN || undefined,
    owner,
    repo,
    event: process.env.GITHUB_EVENT_NAME ?? '',
    payload: JSON.parse(readFileSync(eventPath, 'utf8')),
  };
}

async function gh(ctx: Ctx, method: string, path: string, body?: unknown): Promise<any> {
  if (!ctx.token) throw new GitHubError(401, 'sin GITHUB_TOKEN');
  const res = await fetch(path.startsWith('http') ? path : `${ctx.api}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${ctx.token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': 'tollbar',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new GitHubError(res.status, `GitHub ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function paginate(ctx: Ctx, path: string, max = 1000): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; out.length < max; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const items = (await gh(ctx, 'GET', `${path}${sep}per_page=100&page=${page}`)) as any[];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

async function graphql(ctx: Ctx, query: string, variables: Record<string, unknown>): Promise<any> {
  const j = await gh(ctx, 'POST', ctx.graphqlUrl, { query, variables });
  if (j?.errors?.length) throw new GitHubError(200, `GraphQL: ${j.errors.map((e: any) => e.message).join('; ').slice(0, 300)}`);
  return j.data;
}

// ---------------------------------------------------------------------------
// Output that needs no permissions: workflow annotations and the job summary

function escapeData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}
function escapeProp(s: string): string {
  return escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function annotation(f: Finding): string {
  const level = f.severity === 'critical' || f.severity === 'major' ? 'error' : f.severity === 'minor' ? 'warning' : 'notice';
  const msg = [f.explanation, f.fix && `${tx('Arreglo', 'Fix')}: ${f.fix}`].filter(Boolean).join('\n');
  return `::${level} file=${escapeProp(f.file)},line=${f.line},title=${escapeProp(`tollbar: ${f.title}`)}::${escapeData(msg)}`;
}

// ---------------------------------------------------------------------------
// PR helpers

/** New-side lines that GitHub accepts for inline comments: any line inside a hunk. */
export function commentableLines(files: FileDiff[]): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  for (const f of files) {
    const set = new Set<number>();
    for (const h of f.hunks) {
      let n = h.newStart;
      for (const l of h.lines) {
        if (l[0] === '+' || l[0] === ' ') set.add(n++);
      }
    }
    map.set(f.path, set);
  }
  return map;
}

export function inlineBody(f: Finding): string {
  const parts = [`**${SEV_ICON[f.severity]} [${sevLabel(f.severity)}] ${f.title}**`, '', f.explanation];
  if (f.fix) parts.push('', `**${tx('Arreglo', 'Fix')}:** ${f.fix}`);
  if (f.suggestion) parts.push('', '```suggestion', f.suggestion, '```');
  parts.push(
    '',
    `<details><summary>${tx('Prompt para tu agente', 'Prompt for your agent')}</summary>`,
    '',
    '```',
    tx(`En ${f.file}:${f.line}: ${f.title}. ${f.fix ?? ''} Verificá que el problema sea real antes de cambiar el código.`, `In ${f.file}:${f.line}: ${f.title}. ${f.fix ?? ''} Check that the problem is real before changing the code.`).trim(),
    '```',
    '</details>',
    '',
    `<sub>tollbar · ${f.source === 'rule' ? `${tx('regla', 'rule')} \`${f.rule}\`` : tx('IA', 'AI')}</sub>`,
    `<!-- tollbar:fp=${f.id} -->`,
  );
  return parts.join('\n');
}

function summaryBody(r: ReviewResult, headSha: string, extra: string[]): string {
  const body = [`${SUMMARY_MARKER} sha=${headSha} -->`, renderMarkdown(r), ...extra].join('\n\n');
  return body.length > 60000 ? body.slice(0, 60000) + tx('\n\n_(resumen recortado)_', '\n\n_(summary truncated)_') : body;
}

interface Thread {
  id: string;
  isResolved: boolean;
  path: string;
  line: number | null;
  commentId: number;
  fp: string | null;
  /** Rule id when a rule opened the thread; undefined when the AI did. */
  rule?: string;
}

async function listThreads(ctx: Ctx, pr: number): Promise<Thread[]> {
  const query = `query($owner:String!,$repo:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$pr){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved path line comments(first:1){nodes{databaseId body}}}}}}}`;
  const out: Thread[] = [];
  let after: string | null = null;
  for (let i = 0; i < 10; i++) {
    const data: any = await graphql(ctx, query, { owner: ctx.owner, repo: ctx.repo, pr, after });
    const rt = data?.repository?.pullRequest?.reviewThreads;
    for (const t of rt?.nodes ?? []) {
      const first = t.comments?.nodes?.[0];
      const fp = FP_RE.exec(first?.body ?? '')?.[1] ?? null;
      if (!fp) continue; // only threads tollbar started
      const rule = threadRule(first?.body ?? '');
      out.push({ id: t.id, isResolved: t.isResolved, path: t.path, line: t.line, commentId: first.databaseId, fp, rule });
    }
    if (!rt?.pageInfo?.hasNextPage) break;
    after = rt.pageInfo.endCursor;
  }
  return out;
}

/** The rule a tollbar thread is about, from its footer; threads written in either language (older comments are Spanish). */
export function threadRule(body: string): string | undefined {
  return /(?:regla|rule) `([\w-]+)`/.exec(body)?.[1];
}

const near = (a: number | null, b: number, d = 2) => a !== null && Math.abs(a - b) <= d;

/**
 * Whether a finding is the problem a thread already talks about. Rule findings have stable ids, so
 * only the id or the same rule nearby counts; AI wording and quotes drift between runs, so an AI
 * finding also matches an AI thread a couple of lines away.
 */
export function sameProblem(t: { fp: string | null; path: string; line: number | null; rule?: string }, f: Finding): boolean {
  if (t.fp === f.id) return true;
  if (t.path !== f.file || !near(t.line, f.line)) return false;
  return f.source === 'rule' ? t.rule === f.rule : t.rule === undefined;
}

// ---------------------------------------------------------------------------

export interface GithubOptions extends Omit<ReviewOptions, 'cwd' | 'base' | 'head' | 'commit' | 'uncommitted' | 'sinceDeploy'> {
  cwd: string;
  /** Where progress and workflow warnings go (default: stderr). */
  log?: (m: string) => void;
  /** Review the whole PR on every push, never only what changed since the last review (SARIF needs the full picture). */
  fullPr?: boolean;
}

export interface GithubOutcome {
  result: ReviewResult | null;
  posted: { reviewComments: number; resolved: number; summary: 'created' | 'updated' | 'none'; commitComment: boolean };
  warnings: string[];
  /** Set when a reply turned into a learning. */
  learned?: { file: string; entry: string; commit: string | null } | null;
}

const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * A reply like "ignorar, es a propósito" to a tollbar comment becomes a learning: appended to the
 * learnings file on the PR branch (Contents API, no checkout needed), answered and resolved.
 * Only people with write access count, so outsiders can't teach tollbar to look away.
 */
async function handleReply(ctx: Ctx, root: string, warn: (m: string) => void, log: (m: string) => void): Promise<GithubOutcome['learned']> {
  const c = ctx.payload.comment;
  const pr = ctx.payload.pull_request;
  if (ctx.payload.action !== 'created' || !c?.in_reply_to_id || !pr) return null;
  if (c.user?.type === 'Bot' || !IGNORE_REPLY.test(c.body ?? '')) {
    log(tx('tollbar: el comentario no pide ignorar nada.', "tollbar: the comment doesn't ask to ignore anything."));
    return null;
  }
  if (!TRUSTED.has(c.author_association)) {
    warn(tx(`@${c.user?.login} no tiene permisos de escritura en el repo: no se anota el aprendizaje.`, `@${c.user?.login} has no write access to the repo: the learning is not recorded.`));
    return null;
  }
  const parent = await gh(ctx, 'GET', `/repos/${ctx.owner}/${ctx.repo}/pulls/comments/${c.in_reply_to_id}`);
  const fp = FP_RE.exec(parent?.body ?? '')?.[1];
  if (!fp) return null; // not a tollbar comment
  const title = /\*\*\S+ \[[^\]]+\] (.+?)\*\*/.exec(parent.body)?.[1] ?? tx('hallazgo', 'finding');
  const reason = String(c.body).replace(/\s+/g, ' ').trim().slice(0, 300);
  const entry = findingEntry({ id: fp, file: parent.path, title } as Finding, reason, `@${c.user.login}`);
  const file = loadConfig(root).learningsFile;

  const reply = (body: string) =>
    gh(ctx, 'POST', `/repos/${ctx.owner}/${ctx.repo}/pulls/${pr.number}/comments/${c.in_reply_to_id}/replies`, { body });

  const sameRepo = pr.head?.repo?.full_name === `${ctx.owner}/${ctx.repo}`;
  if (!sameRepo) {
    await reply(tx(`No puedo escribir en el branch de un fork. Para que no se vuelva a marcar, agregá esta línea a \`${file}\`:\n\n\`\`\`\n${entry}\n\`\`\``, `I can't write to a fork's branch. To stop it being flagged, add this line to \`${file}\`:\n\n\`\`\`\n${entry}\n\`\`\``));
    return { file, entry, commit: null };
  }

  const branch = pr.head.ref as string;
  const path = file.split('/').map(encodeURIComponent).join('/');
  let current = '';
  let sha: string | undefined;
  try {
    const existing = await gh(ctx, 'GET', `/repos/${ctx.owner}/${ctx.repo}/contents/${path}?ref=${encodeURIComponent(branch)}`);
    current = Buffer.from(existing.content ?? '', 'base64').toString('utf8');
    sha = existing.sha;
  } catch (err) {
    if (!(err instanceof GitHubError && err.status === 404)) throw err;
  }
  if (current.includes(`fp:${fp}`)) {
    await reply(tx('Esto ya estaba anotado como falsa alarma. 👍', 'This was already recorded as a false alarm. 👍'));
    return { file, entry, commit: null };
  }
  const put = await gh(ctx, 'PUT', `/repos/${ctx.owner}/${ctx.repo}/contents/${path}`, {
    message: tx(`tollbar: anotar falsa alarma (@${c.user.login})`, `tollbar: record false alarm (@${c.user.login})`),
    content: Buffer.from(appendEntry(current, entry), 'utf8').toString('base64'),
    branch,
    ...(sha ? { sha } : {}),
  });
  const commit = String(put?.commit?.sha ?? '').slice(0, 7);
  await reply(tx(`Anotado en \`${file}\`${commit ? ` (commit ${commit})` : ''}: no lo vuelvo a marcar. Si fue un error, borrá esa línea.`, `Recorded in \`${file}\`${commit ? ` (commit ${commit})` : ''}: I won't flag it again. If that was a mistake, delete that line.`));
  try {
    const t = (await listThreads(ctx, pr.number)).find((x) => x.commentId === Number(c.in_reply_to_id));
    if (t && !t.isResolved) await graphql(ctx, 'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}', { id: t.id });
  } catch (err) {
    warn(tx(`No pude resolver el hilo: ${(err as Error).message}`, `Couldn't resolve the thread: ${(err as Error).message}`));
  }
  return { file, entry, commit: commit || null };
}

export async function runGithub(opts: GithubOptions): Promise<GithubOutcome> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const ctx = context();
  const root = repoRoot(opts.cwd);
  const warnings: string[] = [];
  const posted: GithubOutcome['posted'] = { reviewComments: 0, resolved: 0, summary: 'none', commitComment: false };
  const warn = (m: string) => {
    warnings.push(m);
    log(`::warning title=tollbar::${escapeData(m)}`);
  };

  if (ctx.event === 'pull_request_review_comment') {
    if (!ctx.token) {
      warn(tx('Sin GITHUB_TOKEN no puedo anotar aprendizajes.', "Without GITHUB_TOKEN I can't record learnings."));
      return { result: null, posted, warnings, learned: null };
    }
    try {
      const learned = await handleReply(ctx, root, warn, log);
      return { result: null, posted, warnings, learned };
    } catch (err) {
      const e = err as GitHubError;
      warn(
        e.status === 403
          ? tx('GitHub no dejó escribir: para anotar aprendizajes el workflow necesita "permissions: contents: write".', 'GitHub refused the write: recording learnings needs "permissions: contents: write" in the workflow.')
          : tx(`No pude anotar el aprendizaje: ${e.message}`, `Couldn't record the learning: ${e.message}`),
      );
      return { result: null, posted, warnings, learned: null };
    }
  }

  const pr = ctx.payload.pull_request;
  let baseSha: string;
  let headSha: string;
  let label: string;
  if (pr) {
    if (ctx.event === 'pull_request_target') {
      warn(tx('pull_request_target corre con permisos de escritura sobre código de terceros: tollbar no lo soporta por seguridad. Usá pull_request.', "pull_request_target runs with write permissions on third-party code: tollbar refuses it for security. Use pull_request."));
      return { result: null, posted, warnings, learned: null };
    }
    baseSha = pr.base.sha;
    headSha = pr.head.sha;
    label = `PR #${pr.number}`;
  } else if (ctx.event === 'push') {
    headSha = ctx.payload.after;
    const before: string = ctx.payload.before ?? '';
    baseSha = /^0+$/.test(before) || !before ? `${headSha}~1` : before;
    label = tx(`push a ${String(ctx.payload.ref ?? '').replace('refs/heads/', '')}`, `push to ${String(ctx.payload.ref ?? '').replace('refs/heads/', '')}`);
  } else {
    headSha = process.env.GITHUB_SHA ?? 'HEAD';
    baseSha = `${headSha}~1`;
    label = `commit ${headSha.slice(0, 7)}`;
  }

  // Incremental PR review: the summary comment remembers the last reviewed commit.
  let summaryComment: { id: number; body: string } | null = null;
  let aiFiles: Set<string> | undefined;
  if (pr && ctx.token) {
    try {
      const comments = await paginate(ctx, `/repos/${ctx.owner}/${ctx.repo}/issues/${pr.number}/comments`);
      const c = comments.find((x) => typeof x.body === 'string' && x.body.startsWith(SUMMARY_MARKER));
      if (c) summaryComment = { id: c.id, body: c.body };
    } catch (err) {
      warn(tx(`No pude leer los comentarios del PR: ${(err as Error).message}`, `Couldn't read the PR comments: ${(err as Error).message}`));
    }
    // With SARIF the review is never incremental: code scanning takes each upload as the whole
    // picture, and an alert missing from it gets closed as fixed.
    const lastSha = opts.fullPr ? undefined : /sha=([0-9a-f]{7,40})/.exec(summaryComment?.body ?? '')?.[1];
    if (lastSha === headSha) {
      log(tx('tollbar: este commit ya se revisó; no hay nada nuevo.', 'tollbar: this commit was already reviewed; nothing new.'));
    }
    if (lastSha && lastSha !== headSha && isAncestor(root, lastSha, headSha)) {
      aiFiles = new Set(changedFiles(root, lastSha, headSha));
      log(tx(`tollbar: revisión incremental, la IA mira ${aiFiles.size} archivos que cambiaron desde ${lastSha.slice(0, 7)}.`, `tollbar: incremental review, the AI looks at ${aiFiles.size} files changed since ${lastSha.slice(0, 7)}.`));
    } else if (lastSha === headSha) {
      aiFiles = new Set();
    }
  }

  const { fullPr: _full, log: _log, ...reviewOpts } = opts;
  const result = await review({ ...reviewOpts, base: baseSha, head: headSha, label, aiFiles });

  // Always: annotations on the diff and the job summary (no permissions needed).
  for (const f of result.findings.slice(0, 50)) console.log(annotation(f));
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderMarkdown(result) + '\n', 'utf8');
    } catch {}
  }

  if (!ctx.token) {
    warn(tx('Sin GITHUB_TOKEN: solo anotaciones y resumen del job.', 'No GITHUB_TOKEN: annotations and job summary only.'));
    return { result, posted, warnings, learned: null };
  }

  try {
    if (pr) {
      const lines = commentableLines(result.files);
      const all = [...result.findings, ...result.hidden];
      const reviewedPaths = new Set(aiFiles && aiFiles.size ? [...aiFiles] : result.files.map((f) => f.path));

      let threads: Thread[] = [];
      try {
        threads = await listThreads(ctx, pr.number);
      } catch (err) {
        warn(tx(`No pude leer los hilos del PR (no se resuelven ni se deduplican): ${(err as Error).message}`, `Couldn't read the PR threads (no resolving or dedupe this time): ${(err as Error).message}`));
      }
      const knownFps = new Set(threads.map((t) => t.fp));

      const fresh = result.findings.filter((f) => {
        if (!lines.get(f.file)?.has(f.line)) return false;
        if (knownFps.has(f.id)) return false;
        return !threads.some((t) => !t.isResolved && sameProblem(t, f));
      });

      if (fresh.length) {
        const body = tx(
          `**tollbar** encontró ${fresh.length} ${fresh.length === 1 ? 'problema nuevo' : 'problemas nuevos'}. Resumen completo en el comentario del PR.`,
          `**tollbar** found ${fresh.length} new ${fresh.length === 1 ? 'problem' : 'problems'}. Full summary in the PR comment.`,
        );
        const payload = {
          commit_id: headSha,
          event: 'COMMENT',
          body,
          comments: fresh.map((f) => ({ path: f.file, line: f.line, side: 'RIGHT', body: inlineBody(f) })),
        };
        try {
          await gh(ctx, 'POST', `/repos/${ctx.owner}/${ctx.repo}/pulls/${pr.number}/reviews`, payload);
          posted.reviewComments = fresh.length;
        } catch (err) {
          if (err instanceof GitHubError && err.status === 422) {
            warn(tx(`GitHub rechazó algunos comentarios en línea (422); quedan solo en el resumen. ${err.message}`, `GitHub rejected some inline comments (422); they stay in the summary only. ${err.message}`));
          } else throw err;
        }
      }

      // Threads tollbar opened whose problem no longer shows up in a file it re-reviewed.
      for (const t of threads) {
        if (t.isResolved || !reviewedPaths.has(t.path)) continue;
        const stillThere = [...all, ...result.suppressed].some((f) => sameProblem(t, f));
        if (stillThere) continue;
        try {
          await gh(ctx, 'POST', `/repos/${ctx.owner}/${ctx.repo}/pulls/${pr.number}/comments/${t.commentId}/replies`, {
            body: tx(`Parece resuelto en ${headSha.slice(0, 7)}. ✅`, `Looks fixed in ${headSha.slice(0, 7)}. ✅`),
          });
          await graphql(ctx, 'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}', { id: t.id });
          posted.resolved++;
        } catch (err) {
          warn(tx(`No pude resolver un hilo: ${(err as Error).message}`, `Couldn't resolve a thread: ${(err as Error).message}`));
        }
      }

      const extra: string[] = [];
      if (aiFiles) extra.push(tx(`<sub>Revisión incremental: la IA miró ${aiFiles.size} archivos nuevos o cambiados desde la revisión anterior.</sub>`, `<sub>Incremental review: the AI looked at ${aiFiles.size} files new or changed since the previous review.</sub>`));
      const open = threads.filter((t) => !t.isResolved).length - posted.resolved;
      if (open > 0) extra.push(tx(`<sub>${open} ${open === 1 ? 'hilo abierto' : 'hilos abiertos'} de revisiones anteriores.</sub>`, `<sub>${open} open ${open === 1 ? 'thread' : 'threads'} from earlier reviews.</sub>`));
      const body = summaryBody(result, headSha, extra);
      if (summaryComment) {
        await gh(ctx, 'PATCH', `/repos/${ctx.owner}/${ctx.repo}/issues/comments/${summaryComment.id}`, { body });
        posted.summary = 'updated';
      } else {
        await gh(ctx, 'POST', `/repos/${ctx.owner}/${ctx.repo}/issues/${pr.number}/comments`, { body });
        posted.summary = 'created';
      }
    } else if (ctx.event === 'push' && result.findings.length) {
      await gh(ctx, 'POST', `/repos/${ctx.owner}/${ctx.repo}/commits/${headSha}/comments`, { body: renderMarkdown(result) });
      posted.commitComment = true;
    }
  } catch (err) {
    const e = err as GitHubError;
    if (e.status === 403 || e.status === 401) {
      warn(
        tx(
          `GitHub no dejó publicar (${e.status}). En el workflow poné "permissions: pull-requests: write" (y "contents: write" para comentar commits). En PRs desde forks el token es de solo lectura: quedan las anotaciones y el resumen del job.`,
          `GitHub refused to post (${e.status}). Add "permissions: pull-requests: write" to the workflow (and "contents: write" to comment on commits). On fork PRs the token is read-only: annotations and the job summary remain.`,
        ),
      );
    } else warn(tx(`No pude publicar en GitHub: ${e.message}`, `Couldn't post to GitHub: ${e.message}`));
  }

  return { result, posted, warnings, learned: null };
}
