import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { annotation, runGithub, sameProblem, threadRule } from '../src/github.ts';
import type { Finding } from '../src/types.ts';

// ---- fake GitHub with state ----
interface Thread {
  id: string;
  isResolved: boolean;
  path: string;
  line: number;
  comments: Array<{ databaseId: number; body: string }>;
}
const state = {
  issueComments: [] as Array<{ id: number; body: string }>,
  reviews: [] as any[],
  threads: [] as Thread[],
  replies: [] as Array<{ to: number; body: string }>,
  commitComments: [] as Array<{ sha: string; body: string }>,
  files: new Map<string, { content: string; sha: string }>(),
  contentPuts: [] as any[],
};
let nextId = 100;
let server: Server;
let api = '';

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      const url = (req.url ?? '').split('?')[0];
      const send = (code: number, data: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.headers.authorization !== 'Bearer test-token') return send(401, { message: 'bad token' });
      if (req.method === 'GET' && url === '/repos/o/r/issues/1/comments') return send(200, state.issueComments);
      if (req.method === 'POST' && url === '/repos/o/r/issues/1/comments') {
        const c = { id: nextId++, body: body.body };
        state.issueComments.push(c);
        return send(201, c);
      }
      const patch = /^\/repos\/o\/r\/issues\/comments\/(\d+)$/.exec(url);
      if (req.method === 'PATCH' && patch) {
        const c = state.issueComments.find((x) => x.id === Number(patch[1]))!;
        c.body = body.body;
        return send(200, c);
      }
      if (req.method === 'POST' && url === '/repos/o/r/pulls/1/reviews') {
        state.reviews.push(body);
        for (const c of body.comments) {
          state.threads.push({ id: `T${nextId}`, isResolved: false, path: c.path, line: c.line, comments: [{ databaseId: nextId++, body: c.body }] });
        }
        return send(200, { id: nextId++ });
      }
      const reply = /^\/repos\/o\/r\/pulls\/1\/comments\/(\d+)\/replies$/.exec(url);
      if (req.method === 'POST' && reply) {
        state.replies.push({ to: Number(reply[1]), body: body.body });
        return send(201, { id: nextId++ });
      }
      const single = /^\/repos\/o\/r\/pulls\/comments\/(\d+)$/.exec(url);
      if (req.method === 'GET' && single) {
        const t = state.threads.find((x) => x.comments[0].databaseId === Number(single[1]));
        return t ? send(200, { id: Number(single[1]), body: t.comments[0].body, path: t.path }) : send(404, {});
      }
      if (url === '/repos/o/r/contents/.tollbar/learnings.md') {
        if (req.method === 'GET') {
          const f = state.files.get('.tollbar/learnings.md');
          return f ? send(200, { content: Buffer.from(f.content).toString('base64'), sha: f.sha }) : send(404, { message: 'Not Found' });
        }
        if (req.method === 'PUT') {
          const prev = state.files.get('.tollbar/learnings.md');
          if (prev && body.sha !== prev.sha) return send(409, { message: 'sha mismatch' });
          state.files.set('.tollbar/learnings.md', { content: Buffer.from(body.content, 'base64').toString('utf8'), sha: `s${nextId++}` });
          state.contentPuts.push(body);
          return send(200, { commit: { sha: 'abc1234567890' } });
        }
      }
      const commit = /^\/repos\/o\/r\/commits\/([0-9a-f]+)\/comments$/.exec(url);
      if (req.method === 'POST' && commit) {
        state.commitComments.push({ sha: commit[1], body: body.body });
        return send(201, { id: nextId++ });
      }
      if (req.method === 'POST' && url === '/graphql') {
        if (body.query.includes('resolveReviewThread')) {
          const t = state.threads.find((x) => x.id === body.variables.id)!;
          t.isResolved = true;
          return send(200, { data: { resolveReviewThread: { thread: { id: t.id, isResolved: true } } } });
        }
        return send(200, {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: state.threads.map((t) => ({ id: t.id, isResolved: t.isResolved, path: t.path, line: t.line, comments: { nodes: t.comments } })),
                },
              },
            },
          },
        });
      }
      send(404, { message: `no mock for ${req.method} ${url}` });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

// ---- a real git repo with a PR ----
let dir = '';
const sh = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();

function write(path: string, content: string) {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
}

function setEvent(payload: unknown, name = 'pull_request') {
  const p = join(dir, '..', `event-${nextId++}.json`);
  writeFileSync(p, JSON.stringify(payload));
  process.env.GITHUB_EVENT_PATH = p;
  process.env.GITHUB_EVENT_NAME = name;
}

const quiet = { log: () => {}, ai: false, checkRegistry: false } as const;

test('PR flow: post, dedupe, resolve fixed threads, update summary', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-gh-'));
  dir = join(parent, 'repo');
  mkdirSync(dir);
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  write('a.js', 'export const x = 1;\n');
  write('plugin.php', '<?php\n// plugin\n');
  sh('add', '-A');
  sh('commit', '-qm', 'base');
  const base = sh('rev-parse', 'HEAD');

  write('a.js', 'export const x = 1;\nexport function f() {\n  debugger;\n  return 2;\n}\n');
  write('plugin.php', '<?php\n// plugin\nfunction del($id) {\n  global $wpdb;\n  $wpdb->query("DELETE FROM t WHERE id = $id");\n}\n');
  sh('add', '-A');
  sh('commit', '-qm', 'feature');
  const head1 = sh('rev-parse', 'HEAD');

  Object.assign(process.env, {
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 'test-token',
    GITHUB_API_URL: api,
    GITHUB_GRAPHQL_URL: `${api}/graphql`,
    GITHUB_STEP_SUMMARY: join(parent, 'summary.md'),
  });
  const origLog = console.log;
  console.log = () => {}; // silence annotations

  try {
    // run 1: two problems get inline comments, the summary is created
    setEvent({ pull_request: { number: 1, base: { sha: base }, head: { sha: head1 } } });
    let out = await runGithub({ cwd: dir, ...quiet });
    assert.equal(out.posted.summary, 'created');
    assert.equal(state.reviews.length, 1);
    const paths = state.reviews[0].comments.map((c: any) => `${c.path}:${c.line}`).sort();
    assert.deepEqual(paths, ['a.js:3', 'plugin.php:5']);
    assert.equal(state.reviews[0].commit_id, head1);
    assert.match(state.reviews[0].comments[0].body, /<!-- tollbar:fp=[0-9a-f]{12} -->/);
    assert.match(state.issueComments[0].body, new RegExp(`^<!-- tollbar:summary sha=${head1} -->`));
    assert.match(readFileSync(join(parent, 'summary.md'), 'utf8'), /BLOQUEA|REVISAR/);

    // run 2: same commit again, nothing new is posted
    let logs: string[] = [];
    out = await runGithub({ cwd: dir, ...quiet, log: (m) => logs.push(m) });
    assert.equal(state.reviews.length, 1);
    assert.equal(out.posted.summary, 'updated');
    assert.equal(state.issueComments.length, 1);
    assert.ok(logs.some((m) => /ya se revisó/.test(m)));

    // with SARIF (fullPr) the PR is always reviewed in full: code scanning closes what an upload leaves out
    logs = [];
    out = await runGithub({ cwd: dir, ...quiet, log: (m) => logs.push(m), fullPr: true });
    assert.ok(!logs.some((m) => /ya se revisó|incremental/.test(m)), logs.join('\n'));
    assert.equal(out.result!.findings.length, 2);
    assert.equal(state.reviews.length, 1, 'still no repeated comments');

    // run 3: the debugger is fixed, its thread gets resolved; the SQL one stays open
    write('a.js', 'export const x = 1;\nexport function f() {\n  return 2;\n}\n');
    sh('add', '-A');
    sh('commit', '-qm', 'fix debugger');
    const head2 = sh('rev-parse', 'HEAD');
    setEvent({ pull_request: { number: 1, base: { sha: base }, head: { sha: head2 } } });
    out = await runGithub({ cwd: dir, ...quiet });
    assert.equal(out.posted.resolved, 1);
    const jsThread = state.threads.find((t) => t.path === 'a.js')!;
    const phpThread = state.threads.find((t) => t.path === 'plugin.php')!;
    assert.equal(jsThread.isResolved, true);
    assert.equal(phpThread.isResolved, false);
    assert.equal(state.replies.length, 1);
    assert.equal(state.reviews.length, 1);
    assert.match(state.issueComments[0].body, new RegExp(`sha=${head2}`));

    // push event without a PR: one commit comment
    setEvent({ ref: 'refs/heads/main', before: base, after: head2 }, 'push');
    out = await runGithub({ cwd: dir, ...quiet });
    assert.equal(out.posted.commitComment, true);
    assert.equal(state.commitComments[0].sha, head2);

    // no token: still works, only warns
    delete process.env.GITHUB_TOKEN;
    setEvent({ pull_request: { number: 1, base: { sha: base }, head: { sha: head2 } } });
    out = await runGithub({ cwd: dir, ...quiet });
    assert.ok(out.result && out.result.findings.length > 0);
    assert.ok(out.warnings.some((w) => /Sin GITHUB_TOKEN/.test(w)));

    // pull_request_target is refused
    setEvent({ pull_request: { number: 1, base: { sha: base }, head: { sha: head2 } } }, 'pull_request_target');
    out = await runGithub({ cwd: dir, ...quiet });
    assert.equal(out.result, null);
  } finally {
    console.log = origLog;
    rmSync(parent, { recursive: true, force: true });
  }
});

test('reply "falso positivo" becomes a learning on the PR branch', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-gh2-'));
  dir = join(parent, 'repo');
  mkdirSync(dir);
  sh('init', '-q');
  process.env.GITHUB_TOKEN = 'test-token';
  const php = state.threads.find((t) => t.path === 'plugin.php')!;
  php.isResolved = false;
  const parentId = php.comments[0].databaseId;
  const event = (author: string, body: string) => ({
    action: 'created',
    comment: { id: 999, in_reply_to_id: parentId, body, author_association: author, user: { login: 'ana', type: 'User' } },
    pull_request: { number: 1, head: { ref: 'feature', repo: { full_name: 'o/r' } } },
  });
  try {
    // someone without write access: ignored
    setEvent(event('NONE', 'falso positivo'), 'pull_request_review_comment');
    let out = await runGithub({ cwd: dir, ...quiet });
    assert.equal(out.learned, null);
    assert.ok(out.warnings.some((w) => /permisos/.test(w)));

    // a reply that isn't asking to ignore anything
    setEvent(event('OWNER', 'buenísimo, lo arreglo'), 'pull_request_review_comment');
    out = await runGithub({ cwd: dir, ...quiet });
    assert.equal(out.learned, null);
    assert.equal(state.contentPuts.length, 0);

    // the owner says it's a false alarm
    const replies = state.replies.length;
    setEvent(event('OWNER', 'Falso positivo: el id ya viene validado por el router'), 'pull_request_review_comment');
    out = await runGithub({ cwd: dir, ...quiet });
    assert.equal(out.learned?.commit, 'abc1234');
    assert.equal(state.contentPuts[0].branch, 'feature');
    const saved = state.files.get('.tollbar/learnings.md')!.content;
    assert.match(saved, /^# Aprendizajes de tollbar/);
    assert.match(saved, /`plugin.php`: "Consulta SQL armada con variables \(inyección SQL\)"\. Falso positivo: el id ya viene validado por el router \(@ana\) <!-- fp:[0-9a-f]{12} -->/);
    assert.equal(state.replies.length, replies + 1);
    assert.match(state.replies.at(-1)!.body, /Anotado en `.tollbar\/learnings.md` \(commit abc1234\)/);
    assert.equal(php.isResolved, true);

    // asking again doesn't duplicate the entry
    setEvent(event('OWNER', 'ignorar'), 'pull_request_review_comment');
    await runGithub({ cwd: dir, ...quiet });
    assert.equal(state.contentPuts.length, 1);
    assert.match(state.replies.at(-1)!.body, /ya estaba anotado/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('sameProblem: a different rule on the next line is a new problem', () => {
  const ruleThread = { fp: 'aaaaaaaaaaaa', path: 'p.php', line: 3, rule: 'debug-wp' };
  const aiThread = { fp: 'bbbbbbbbbbbb', path: 'p.php', line: 10 };
  const f = (over: Partial<Finding>): Finding => ({
    id: 'cccccccccccc', source: 'rule', rule: 'wp-admin-no-capability', file: 'p.php', line: 4,
    severity: 'major', category: 'security', title: 't', explanation: '', ...over,
  });
  assert.equal(sameProblem(ruleThread, f({})), false); // the case found on real GitHub
  assert.equal(sameProblem(ruleThread, f({ rule: 'debug-wp', line: 5 })), true); // same rule moved
  assert.equal(sameProblem(ruleThread, f({ id: 'aaaaaaaaaaaa', line: 40 })), true); // same fingerprint
  assert.equal(sameProblem(aiThread, f({ source: 'ai', rule: undefined, line: 11 })), true); // AI wording drift
  assert.equal(sameProblem(aiThread, f({ line: 11 })), false); // a rule never merges into an AI thread
});

test('annotation escaping', () => {
  const a = annotation({
    id: 'x', source: 'rule', file: 'a,b.js', line: 3, severity: 'major', category: 'bug',
    title: 'Título: con, comas', explanation: 'línea 1\nlínea 2', fix: '100% seguro',
  });
  assert.equal(a, '::error file=a%2Cb.js,line=3,title=tollbar%3A Título%3A con%2C comas::línea 1%0Alínea 2%0AArreglo: 100%25 seguro');
});

test('rule threads are recognized in both languages (older comments are Spanish)', () => {
  assert.equal(threadRule('<sub>tollbar · rule `wp-sql-concat`</sub>'), 'wp-sql-concat');
  assert.equal(threadRule('<sub>tollbar · regla `js-inner-html`</sub>'), 'js-inner-html');
  assert.equal(threadRule('<sub>tollbar · AI</sub>'), undefined);
});
