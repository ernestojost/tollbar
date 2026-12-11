import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { review } from '../src/review.ts';
import { agentPrompt, renderJson, renderText } from '../src/report.ts';
import { renderSarif } from '../src/sarif.ts';
import { claudeStop } from '../src/hook.ts';
import { sessionStart } from '../src/session.ts';
import { findingEntry } from '../src/learnings.ts';
import { restrictRepoConfig } from '../src/config.ts';
import {
  cleanUserText,
  readTranscript,
  requestAllowed,
  requestFromTask,
  requestFromTranscript,
  REQUEST_MAX_MESSAGES,
} from '../src/request.ts';

const CLI = resolve(import.meta.dirname, '../src/cli.ts');

// ---------------------------------------------------------------------------
// A fake OpenAI-compatible AI that answers each kind of call from a script and records them.

type Kind = 'review' | 'verify' | 'request' | 'request-verify';
const script: { review: any[]; request: any; refute: string[]; failRequest: boolean } = { review: [], request: { not_done: [], unrequested: [] }, refute: [], failRequest: false };
const calls: Array<{ kind: Kind; system: string; user: string }> = [];
let server: Server;
let base = '';

function kindOf(system: string): Kind {
  if (system.startsWith('You compare what a person asked')) return 'request';
  if (system.includes('Another reviewer compared what a person asked')) return 'request-verify';
  if (system.includes('skeptical verifier')) return 'verify';
  return 'review';
}

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages[0].content);
      const user = String(body.messages[1].content);
      const kind = kindOf(system);
      calls.push({ kind, system, user });
      if (kind === 'request' && script.failRequest) {
        res.writeHead(500);
        res.end('boom');
        return;
      }
      const ids = [...user.matchAll(/<finding id="([^"]+)"/g)].map((m) => m[1]);
      const data =
        kind === 'review'
          ? { findings: script.review }
          : kind === 'request'
            ? script.request
            : { verdicts: ids.map((id) => ({ id, keep: !script.refute.includes(id), reason: 'no' })) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(data) } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

function reset(over: Partial<typeof script> = {}) {
  script.review = [];
  script.request = { not_done: [], unrequested: [] };
  script.refute = [];
  script.failRequest = false;
  Object.assign(script, over);
  calls.length = 0;
}
const count = (k: Kind) => calls.filter((c) => c.kind === k).length;

const ENV_KEYS = ['TOLLBAR_CONFIG', 'TOLLBAR_TEST_KEY', 'TOLLBAR_USAGE_FILE', 'TOLLBAR_CACHE_SECRET_FILE', 'TOLLBAR_SESSIONS_DIR', 'TOLLBAR_STOP_SCOPE'] as const;

/** A repo with a committed base and a working-tree change, and a personal config pointing at the fake AI. */
function setup(opts: { verify?: boolean; requestCheck?: boolean | null; provider?: string } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-rq-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'login.js'), 'export function login(user) {\n  return check(user);\n}\n');
  writeFileSync(join(dir, 'config.js'), 'export const timeout = 30;\n');
  writeFileSync(join(dir, 'old.js'), 'export const legacy = true;\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  const head = sh('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'login.js'), 'export function login(user) {\n  if (!user.email.includes("@")) throw new Error("bad email");\n  return check(user);\n}\n');
  writeFileSync(join(dir, 'config.js'), 'export const timeout = 5;\n');
  const userFile = join(parent, 'config.yml');
  const rc = opts.requestCheck === undefined ? 'request_check: true\n' : opts.requestCheck === null ? '' : `request_check: ${opts.requestCheck}\n`;
  writeFileSync(
    userFile,
    `ai:\n  provider: ${opts.provider ?? 'openai-compatible'}\n  base_url: ${base}/v1\n  api_key_env: TOLLBAR_TEST_KEY\n  model: m\n  verify: ${opts.verify ?? false}\ncheck_registry: false\n${rc}`,
  );
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.TOLLBAR_CONFIG = userFile;
  process.env.TOLLBAR_TEST_KEY = 'not-a-real-key';
  process.env.TOLLBAR_USAGE_FILE = join(parent, 'usage.json');
  process.env.TOLLBAR_CACHE_SECRET_FILE = join(parent, 'cache-secret');
  process.env.TOLLBAR_SESSIONS_DIR = join(parent, 'sessions');
  // These transcripts hold only typed messages (the test writes the files, not an agent's tools), so
  // attribution would leave every file out: it has its own tests in attribution.test.ts.
  process.env.TOLLBAR_STOP_SCOPE = 'all';
  return {
    dir,
    parent,
    head,
    sh,
    env: { ...process.env },
    done: () => {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

// Transcript lines, as Claude Code writes them.
const iso = (ms: number) => new Date(ms).toISOString();
const typed = (text: unknown, at: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: text }, timestamp: iso(at), origin: { kind: 'human' }, promptSource: 'sdk', ...extra });
const toolUse = (name: string, input: Record<string, unknown>, at: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name, input }] }, timestamp: iso(at), ...extra });
const toolResult = (at: number) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] }, toolUseResult: { stdout: 'ok' }, timestamp: iso(at) });

const ASK = 'validá el email en el login y agregá un botón de logout en el header';
const NOT_DONE = { message: 1, quote: 'agregá un botón de logout en el header', title: 'Falta el botón de logout', explanation: 'El cambio solo toca el login.', confidence: 0.9 };
const UNREQ = { file: 'config.js', line: 1, evidence: 'export const timeout = 5;', title: 'Bajó el timeout de 30 a 5', explanation: 'Nadie pidió cambiar el timeout.', confidence: 0.9 };

// ---------------------------------------------------------------------------
// Reading the transcript

test('transcript: only what a person typed, in order, cleaned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-tr-'));
  try {
    const t0 = Date.parse('2026-12-08T10:00:00Z');
    const p = join(dir, 's.jsonl');
    writeFileSync(
      p,
      [
        JSON.stringify({ type: 'queue-operation', operation: 'enqueue' }),
        typed('primero: armá el login', t0),
        toolResult(t0 + 1),
        typed('Caveat: injected', t0 + 2, { isMeta: true }),
        typed('This session is being continued… (summary)', t0 + 3, { isCompactSummary: true }),
        typed('subagent prompt', t0 + 4, { isSidechain: true }),
        typed('<task-notification>done</task-notification>', t0 + 5, { origin: { kind: 'task-notification' }, promptSource: 'system' }),
        '{"type":"user", this line is broken',
        typed([{ type: 'text', text: '<ide_opened_file>The user opened a.ts</ide_opened_file>' }, { type: 'text', text: 'después: <system-reminder>x</system-reminder>agregá el logout' }, { type: 'image', source: {} }], t0 + 6),
        typed('<command-message>impeccable</command-message>\n<command-name>/impeccable</command-name>\n<command-args>polish the landing</command-args>', t0 + 7),
        typed('<command-name>/clear</command-name><command-args></command-args>', t0 + 8),
        typed('[Request interrupted by user]', t0 + 9),
        typed('<pasted_content id="1">error: boom</pasted_content> arreglá esto', t0 + 10),
        JSON.stringify({ type: 'attachment', attachment: { type: 'x' } }),
      ].join('\n') + '\n',
    );
    const r = readTranscript(p);
    assert.deepEqual(
      r.messages.map((m) => m.text),
      ['primero: armá el login', 'después: agregá el logout\n[image attached, not sent]', '/impeccable polish the landing', 'error: boom arreglá esto'],
    );
    assert.equal(r.complete, true);
    assert.equal(r.messages[0].at, t0);

    // A missing file or one with nothing typed gives no request, and never throws.
    assert.deepEqual(readTranscript(join(dir, 'nope.jsonl')).messages, []);
    writeFileSync(join(dir, 'junk.jsonl'), 'not json\n{"type":"user"\n');
    assert.equal(requestFromTranscript({ transcript_path: join(dir, 'junk.jsonl') }, undefined, { repos: 1 }), undefined);
    assert.equal(requestFromTranscript({ transcript_path: join(dir, 'nope.jsonl') }, undefined, { repos: 1 }), undefined);
    assert.equal(requestFromTranscript({}, undefined, { repos: 1 }), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanUserText: injected blocks go, the person’s words stay', () => {
  assert.equal(cleanUserText('<ide_selection>code</ide_selection>arreglá esto'), 'arreglá esto');
  assert.equal(cleanUserText('<local-command-stdout>ok</local-command-stdout>'), '');
  assert.equal(cleanUserText('<some-new-tag>anything</some-new-tag>'), '');
  assert.equal(cleanUserText('use <b>bold</b> here'), 'use <b>bold</b> here');
  assert.equal(cleanUserText('<command-name>review</command-name><command-args>src/</command-args>'), '/review src/');
  assert.equal(cleanUserText('Stop hook feedback:\ntollbar compared what the user asked'), '');
});

test('transcript: reads from the end of a large file within the cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-tr-'));
  try {
    const t0 = Date.parse('2026-12-08T10:00:00Z');
    const p = join(dir, 'big.jsonl');
    writeFileSync(p, typed('the very first ask, far away', t0) + '\n');
    const filler = JSON.stringify({ type: 'attachment', attachment: { type: 'x', content: 'y'.repeat(1000) } }) + '\n';
    const block = filler.repeat(1024); // ~1 MB
    for (let i = 0; i < 34; i++) appendFileSync(p, block);
    appendFileSync(p, typed('the latest ask', t0 + 1000) + '\n');
    const started = Date.now();
    const r = readTranscript(p);
    assert.deepEqual(
      r.messages.map((m) => m.text),
      ['the latest ask'],
    );
    assert.equal(r.complete, false, 'stopped at the byte cap before the start of the file');
    assert.ok(Date.now() - started < 5000);
    // Not complete: "not done" can't be judged (the request may have started further back).
    const req = requestFromTranscript({ transcript_path: p }, undefined, { repos: 1 })!;
    assert.equal(req.judgeMissing, false);
    assert.equal(req.whyNoMissing, 'partial');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('request from the transcript: window, clipping, current messages, secrets, actions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tollbar-tr-'));
  try {
    const t0 = Date.parse('2026-12-08T10:00:00Z');
    const p = join(dir, 's.jsonl');
    const lines: string[] = [];
    for (let i = 1; i <= 15; i++) {
      lines.push(typed(`pedido número ${i} con algo de texto`, t0 + i * 1000));
      if (i === 14) lines.push(toolUse('Edit', { file_path: join(dir, 'src', 'old.ts') }, t0 + 14_200)); // before the current ones: not listed
    }
    lines.push(typed(`usá esta clave sk-ant-${'a'.repeat(30)} y ${'x'.repeat(6000)} fin`, t0 + 20_000));
    lines.push(toolUse('Write', { file_path: join(dir, 'src', 'a.ts'), content: 'x' }, t0 + 21_000));
    lines.push(toolUse('Bash', { command: 'npm   test', description: 'run tests' }, t0 + 22_000));
    lines.push(toolUse('Write', { file_path: join(dir, 'src', 'a.ts'), content: 'y' }, t0 + 23_000));
    lines.push(toolUse('Task', { prompt: 'x' }, t0 + 23_500, { isSidechain: true }));
    writeFileSync(p, lines.join('\n') + '\n');

    const session = { startedAt: t0, requestAt: t0 + 14_500, repos: {}, handedBack: [] };
    const r = requestFromTranscript({ transcript_path: p, last_assistant_message: 'Listo, hice todo.' }, session, { repos: 1, root: dir })!;
    assert.equal(r.messages.length <= REQUEST_MAX_MESSAGES, true);
    const newest = r.messages[r.messages.length - 1];
    assert.ok(newest.text.includes('[REDACTED]') && !newest.text.includes('sk-ant-'), 'secrets are masked');
    assert.ok(newest.text.includes('chars clipped') && newest.text.length < 4200, 'the newest is clipped to 4000');
    assert.ok(newest.text.endsWith('fin'), 'the end of a long message is kept');
    assert.deepEqual(
      r.messages.filter((m) => m.current).map((m) => m.text.slice(0, 18)),
      ['pedido número 15 c', newest.text.slice(0, 18)],
      'only messages after the last check are current',
    );
    assert.equal(r.judgeMissing, true);
    assert.equal(r.agentSaid, 'Listo, hice todo.');
    assert.deepEqual(r.actions, ['Write src/a.ts', 'Bash npm test']);
    assert.equal(r.newestAt, t0 + 20_000);
    assert.ok(r.messages.reduce((s, m) => s + m.text.length, 0) <= 8000 + 200);

    // No memory of the session: only the newest message is current.
    const fresh = requestFromTranscript({ transcript_path: p }, undefined, { repos: 1 })!;
    assert.deepEqual(fresh.messages.map((m) => m.current).filter(Boolean).length, 1);
    // When "not done" can't be judged.
    for (const [input, repos, why] of [
      [{ background_tasks: [{ id: 'b1' }] }, 1, 'background'],
      [{ permission_mode: 'plan' }, 1, 'plan'],
      [{}, 2, 'many-repos'],
    ] as const) {
      const x = requestFromTranscript({ transcript_path: p, ...input }, session, { repos })!;
      assert.equal(x.judgeMissing, false);
      assert.equal(x.whyNoMissing, why);
    }
    // Nothing typed since the last check.
    const none = requestFromTranscript({ transcript_path: p }, { ...session, requestAt: t0 + 30_000 }, { repos: 1 })!;
    assert.equal(none.judgeMissing, false);
    assert.equal(none.whyNoMissing, 'nothing-new');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('requestAllowed: --task always; the conversation only where it goes nowhere new, unless turned on', () => {
  const cfg = (provider: string, requestCheck: 'auto' | 'on' | 'off', baseUrl?: string) => ({ requestCheck, ai: { provider, baseUrl } }) as any;
  assert.equal(requestAllowed(cfg('claude-cli', 'auto'), 'transcript'), true);
  assert.equal(requestAllowed(cfg('ollama', 'auto', 'http://localhost:11434/v1'), 'transcript'), true);
  assert.equal(requestAllowed(cfg('ollama', 'auto', 'http://gpu-box:11434/v1'), 'transcript'), false);
  assert.equal(requestAllowed(cfg('anthropic', 'auto'), 'transcript'), false);
  assert.equal(requestAllowed(cfg('anthropic', 'on'), 'transcript'), true);
  assert.equal(requestAllowed(cfg('claude-cli', 'off'), 'transcript'), false);
  assert.equal(requestAllowed(cfg('anthropic', 'off'), 'task'), true);

  // A repo's file may turn it off, never on.
  assert.deepEqual(restrictRepoConfig({ request_check: true }, {}, '.tollbar.yml').repo, {});
  assert.deepEqual(restrictRepoConfig({ request_check: true }, { request_check: true }, '.tollbar.yml').repo, { request_check: true });
  assert.deepEqual(restrictRepoConfig({ request_check: false }, {}, '.tollbar.yml').repo, { request_check: false });
});

// ---------------------------------------------------------------------------
// The check

test('request check: not done and not asked for come back as findings; the agent only gets "not done"', async () => {
  const s = setup();
  reset({ request: { not_done: [NOT_DONE], unrequested: [UNREQ] } });
  try {
    const r = await review({ cwd: s.dir, uncommitted: true, request: requestFromTask(ASK, 'task') });
    assert.equal(r.request?.status, 'checked');
    assert.equal(count('request'), 1);
    const nd = r.findings.find((f) => f.category === 'not-done')!;
    const un = r.findings.find((f) => f.category === 'unrequested')!;
    assert.deepEqual([nd.severity, nd.file, nd.line, nd.evidence], ['major', '', 0, 'agregá un botón de logout en el header']);
    assert.deepEqual([un.severity, un.file, un.line], ['minor', 'config.js', 1]);
    assert.equal(r.blocked, false, 'no gate set');
    // The request and the whole change went in one separate call.
    const sent = calls.find((c) => c.kind === 'request')!.user;
    assert.ok(sent.includes('<message n="1" current="true">') && sent.includes(ASK));
    assert.ok(sent.includes('<changed_files>') && sent.includes('- config.js · modified · +1 −1'));
    assert.ok(!calls.find((c) => c.kind === 'review')!.user.includes(ASK), 'the code review parts never see the request');

    const text = renderText(r, false);
    assert.match(text, /Pedido sin hacer · el pedido · IA/);
    assert.match(text, /> "agregá un botón de logout en el header"/);
    assert.match(text, /No pedido · config\.js:1 · IA/);
    assert.match(text, /pedido: 1 mensaje comparado/);
    const prompt = agentPrompt(r);
    assert.match(prompt, /Esto parece pedido y no hecho:\n1\. "agregá un botón de logout en el header"/);
    assert.ok(!prompt.includes('timeout'), 'changes nobody asked for are the person’s call, not the agent’s');
    assert.equal(JSON.parse(renderJson(r)).request.status, 'checked');

    // SARIF: the unrequested change is a result; "not done" has no location, so it is a notification.
    const sarif = JSON.parse(renderSarif(r, '0.0.0'));
    assert.deepEqual(sarif.runs[0].results.map((x: any) => x.ruleId), ['ai/unrequested']);
    assert.ok(sarif.runs[0].invocations[0].toolExecutionNotifications.some((n: any) => n.message.text.includes('logout')));
    // tollbar ignore on a request finding.
    assert.match(findingEntry(nd, 'ya está en otro PR'), /^- \(pedido\): "Falta el botón de logout"\. ya está en otro PR <!-- fp:[0-9a-f]{12} -->$/);
  } finally {
    s.done();
  }
});

test('request check: what is checked in code before anything is shown', async () => {
  const s = setup();
  try {
    // A quote that isn't in what was asked, low confidence, a file outside the change, a quote that isn't in the diff.
    reset({
      request: {
        not_done: [
          { ...NOT_DONE, quote: 'agregá un modo oscuro' },
          { ...NOT_DONE, confidence: 0.5 },
        ],
        unrequested: [
          { ...UNREQ, file: 'nope.js' },
          { ...UNREQ, evidence: 'export const timeout = 99;' },
          { ...UNREQ, confidence: 0.3 },
        ],
      },
    });
    const r = await review({ cwd: s.dir, uncommitted: true, request: requestFromTask(ASK, 'task') });
    assert.equal(r.findings.filter((f) => f.category === 'not-done' || f.category === 'unrequested').length, 0);
    assert.deepEqual(r.dropped.map((d) => d.reason).sort(), [
      'archivo "nope.js" no está en el cambio',
      'la cita no coincide con el código',
      'la cita no está en lo pedido',
      'poca confianza',
      'poca confianza',
    ]);

    // A file already changed before the request isn't the request's work.
    reset({ request: { not_done: [], unrequested: [UNREQ] } });
    const old = (Date.now() - 3_600_000) / 1000;
    utimesSync(join(s.dir, 'config.js'), old, old);
    const req = { ...requestFromTask(ASK, 'task')!, since: Date.now() - 60_000 };
    const r2 = await review({ cwd: s.dir, uncommitted: true, request: req });
    assert.ok(calls.find((c) => c.kind === 'request')!.user.includes('- config.js · modified · +1 −1 · before_request="true"'));
    assert.deepEqual(r2.dropped.map((d) => d.reason), ['ya estaba cambiado antes del pedido']);

    // "Not done" isn't judged when the request says so: the prompt drops that part and any answer is dropped.
    reset({ request: { not_done: [NOT_DONE], unrequested: [] } });
    const r3 = await review({ cwd: s.dir, uncommitted: true, request: { ...requestFromTask(ASK, 'task')!, judgeMissing: false } });
    assert.ok(calls.find((c) => c.kind === 'request')!.system.includes('Do not report NOT DONE findings this time'));
    assert.equal(r3.findings.filter((f) => f.category === 'not-done').length, 0);
  } finally {
    s.done();
  }
});

test('request check: removed lines and deleted files; a rule finding on the same line does not swallow it', async () => {
  const s = setup();
  try {
    // Only removals: a deleted file, and a line taken out of login.js. No added lines go to the code review.
    s.sh('checkout', '--', '.');
    rmSync(join(s.dir, 'old.js'));
    writeFileSync(join(s.dir, 'login.js'), 'export function login(user) {\n}\n');
    reset({
      request: {
        not_done: [],
        unrequested: [
          { file: 'old.js', line: 0, evidence: 'export const legacy = true;', title: 'Borró old.js', explanation: 'x', confidence: 0.9 },
          { file: 'login.js', line: 2, evidence: 'return check(user);', title: 'Sacó el check', explanation: 'x', confidence: 0.9 },
        ],
      },
    });
    const r = await review({ cwd: s.dir, uncommitted: true, request: requestFromTask('renombrá la variable user en login', 'task') });
    assert.equal(count('review'), 0);
    assert.equal(count('request'), 1, 'a removal-only change is still compared');
    const got = r.findings.filter((f) => f.category === 'unrequested').map((f) => [f.file, f.line]);
    assert.deepEqual(got.sort(), [
      ['login.js', 2],
      ['old.js', 0],
    ]);
    assert.match(renderText(r, false), /No pedido · old\.js · IA/);

    // An unrequested change on a line a rule also flags is still shown (different questions).
    s.sh('checkout', '--', '.');
    writeFileSync(join(s.dir, 'config.js'), 'export const timeout = 5;\nconsole.log("debug", timeout);\n');
    reset({ request: { not_done: [], unrequested: [{ ...UNREQ, line: 2, evidence: 'console.log("debug", timeout);' }] } });
    const r2 = await review({ cwd: s.dir, uncommitted: true, request: requestFromTask('cambiá el timeout a 5 minutos', 'task') });
    const rule = r2.findings.find((f) => f.source === 'rule' && f.file === 'config.js' && f.line === 2);
    if (rule) assert.ok(r2.findings.some((f) => f.category === 'unrequested' && f.line === 2));
  } finally {
    s.done();
  }
});

test('request check: own verification; the code verifier never sees request findings', async () => {
  const s = setup({ verify: true });
  try {
    reset({
      review: [{ file: 'login.js', line: 2, severity: 'major', category: 'bug', title: 'Crashes without email', explanation: 'e', fix: 'f', suggestion: '', evidence: 'if (!user.email.includes("@")) throw new Error("bad email");', confidence: 0.9 }],
      request: { not_done: [NOT_DONE], unrequested: [UNREQ] },
      refute: ['r1'],
    });
    const r = await review({ cwd: s.dir, uncommitted: true, request: requestFromTask(ASK, 'task') });
    assert.deepEqual(
      ['review', 'verify', 'request', 'request-verify'].map((k) => count(k as Kind)),
      [1, 1, 1, 1],
    );
    assert.ok(!calls.find((c) => c.kind === 'verify')!.user.includes('logout'));
    assert.ok(calls.find((c) => c.kind === 'request-verify')!.user.includes('<finding id="r0" kind="not_done">'));
    assert.deepEqual(r.findings.map((f) => f.category).sort(), ['bug', 'not-done']);
    assert.ok(r.dropped.some((d) => d.finding.category === 'unrequested' && d.reason.startsWith('verificación')));
  } finally {
    s.done();
  }
});

test('request check: the per-file cache is untouched by the request; the same task on the same change is reused', async () => {
  const s = setup();
  try {
    reset({ request: { not_done: [NOT_DONE], unrequested: [] } });
    await review({ cwd: s.dir, uncommitted: true, request: requestFromTask(ASK, 'task') });
    assert.deepEqual([count('review'), count('request')], [1, 1]);
    reset({ request: { not_done: [NOT_DONE], unrequested: [] } });
    const again = await review({ cwd: s.dir, uncommitted: true, request: requestFromTask(ASK, 'task') });
    assert.deepEqual([count('review'), count('request')], [0, 0], 'nothing changed: both answers reused');
    assert.ok(again.findings.some((f) => f.category === 'not-done'));
    reset();
    await review({ cwd: s.dir, uncommitted: true, request: requestFromTask('solo validá el email en el login', 'task') });
    assert.deepEqual([count('review'), count('request')], [0, 1], 'another request: only the request check runs');
  } finally {
    s.done();
  }
});

test('request check: a failure leaves the review standing; no AI means a note', async () => {
  const s = setup();
  try {
    reset({ failRequest: true });
    const r = await review({ cwd: s.dir, uncommitted: true, request: requestFromTask(ASK, 'task') });
    assert.equal(r.request?.status, 'failed');
    assert.equal(r.aiStatus, 'ran');
    assert.ok(r.notes.some((n) => n.startsWith('No se pudo comparar con lo pedido')));
    assert.deepEqual(r.aiErrors, []);

    reset();
    const off = await review({ cwd: s.dir, uncommitted: true, ai: false, request: requestFromTask(ASK, 'task') });
    assert.equal(calls.length, 0);
    assert.deepEqual([off.request?.status, off.request?.why], ['skipped', 'no ai']);
    assert.ok(off.notes.includes('--task necesita una IA: no se comparó con lo pedido.'));

    // Too short to say what was wanted.
    const short = await review({ cwd: s.dir, uncommitted: true, request: requestFromTask('dale', 'task') });
    assert.deepEqual([short.request?.status, short.request?.why, count('request')], ['skipped', 'too short', 0]);
  } finally {
    s.done();
  }
});

// ---------------------------------------------------------------------------
// The Claude Code Stop hook

function transcriptFor(s: { parent: string }, texts: string[], at = Date.now()): string {
  const p = join(s.parent, 'session.jsonl');
  writeFileSync(p, texts.map((x, i) => typed(x, at + i)).join('\n') + '\n');
  return p;
}

test('stop hook: "not done" goes back to the agent, "not asked for" only to the person, once per session', async () => {
  const s = setup();
  try {
    sessionStart({ session_id: 'rq1', cwd: s.dir });
    const transcript_path = transcriptFor(s, [ASK]);
    reset({ request: { not_done: [NOT_DONE], unrequested: [UNREQ] } });
    const d = await claudeStop({ cwd: s.dir, session_id: 'rq1', transcript_path, last_assistant_message: 'Listo.' }, { ai: true, gate: 'major' });
    assert.equal(d.block, true);
    assert.match(d.reason!, /^tollbar comparó lo que pidió el usuario con los cambios de esta sesión\./);
    assert.match(d.reason!, /1\. "agregá un botón de logout en el header": El cambio solo toca el login\./);
    assert.match(d.reason!, /hacelo ahora o decile claramente al usuario que no está hecho/);
    assert.ok(!d.reason!.includes('timeout'), 'never sent to the agent');
    assert.match(d.notice!, /^tollbar: el agente cambió 1 cosa que no pediste\.\n  2\. config\.js:1  Bajó el timeout de 30 a 5/);
    assert.match(d.notice!, /tollbar ignore 2$/);
    assert.deepEqual(
      d.saved![0].findings.slice(0, 2).map((f) => f.category),
      ['not-done', 'unrequested'],
      'the numbers match what was shown',
    );
    const sent = calls.find((c) => c.kind === 'request')!.user;
    assert.ok(sent.includes('<agent_final_message>\nListo.\n</agent_final_message>'));

    // The agent answered without touching files: same change, so no new comparison and nothing comes back.
    reset({ request: { not_done: [NOT_DONE], unrequested: [UNREQ] } });
    const again = await claudeStop({ cwd: s.dir, session_id: 'rq1', transcript_path, stop_hook_active: false }, { ai: true, gate: 'major' });
    assert.equal(count('request'), 0);
    assert.deepEqual([again.block, again.notice], [false, undefined]);
  } finally {
    s.done();
  }
});

test('stop hook: a later message is current; earlier ones are context', async () => {
  const s = setup();
  try {
    sessionStart({ session_id: 'rq2', cwd: s.dir });
    const p = transcriptFor(s, ['armá el login con validación de email']);
    reset();
    await claudeStop({ cwd: s.dir, session_id: 'rq2', transcript_path: p }, { ai: true, gate: 'major' });
    assert.ok(calls.find((c) => c.kind === 'request')!.user.includes('current="true">\narmá el login'));
    // A new message, and a new change.
    appendFileSync(p, typed('ahora agregá el logout', Date.now() + 1000) + '\n');
    writeFileSync(join(s.dir, 'logout.js'), 'export function logout() {}\n');
    reset();
    await claudeStop({ cwd: s.dir, session_id: 'rq2', transcript_path: p }, { ai: true, gate: 'major' });
    const sent = calls.find((c) => c.kind === 'request')!.user;
    assert.match(sent, /<message n="1"[^>]*>\narmá el login/);
    assert.ok(!/<message n="1"[^>]*current/.test(sent));
    assert.match(sent, /<message n="2"[^>]* current="true">\nahora agregá el logout/);
  } finally {
    s.done();
  }
});

test('stop hook: no request check without --ai, with request_check: false, or with an API provider by default', async () => {
  for (const [label, rc, ai] of [
    ['rules-only hook', true, false],
    ['request_check: false', false, true],
    ['auto with an API provider', null, true],
  ] as const) {
    const s = setup({ requestCheck: rc });
    try {
      sessionStart({ session_id: 'rq3', cwd: s.dir });
      const transcript_path = transcriptFor(s, [ASK]);
      reset({ request: { not_done: [NOT_DONE], unrequested: [UNREQ] } });
      const d = await claudeStop({ cwd: s.dir, session_id: 'rq3', transcript_path }, { ai, gate: 'major' });
      assert.equal(count('request'), 0, label);
      assert.equal(d.result?.request, undefined, label);
      assert.equal(d.notice, undefined, label);
    } finally {
      s.done();
    }
  }
});

// ---------------------------------------------------------------------------
// The command line

// Async: the fake AI answers from this same process, so a blocking spawn would wait on itself.
function cli(s: { dir: string; env: NodeJS.ProcessEnv }, args: string[], input?: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: s.dir, env: { ...s.env, NO_COLOR: '1' } });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => done({ code, out, err }));
    child.stdin.end(input ?? '');
  });
}

test('cli: --task, --task-file, their limits, and the dry run', async () => {
  const s = setup();
  try {
    assert.match((await cli(s, ['review', '--task', 'a', '--task-file', 'b'])).err, /Usá una sola: --task, --task-file o --transcript\./);
    assert.match((await cli(s, ['review', '--all', '--task', ASK])).err, /--task no va con --all/);

    const off = await cli(s, ['review', '--no-ai', '--task', ASK]);
    assert.equal(off.code, 0);
    assert.match(off.out, /--task necesita una IA: no se comparó con lo pedido\./);

    reset();
    const dump = join(s.parent, 'sent.txt');
    const dry = await cli(s, ['review', '--dry-run', '--dump', dump, '--task-file', '-'], ASK);
    assert.equal(dry.code, 0);
    assert.match(dry.out, /También va: lo pedido \(1 mensaje, ~\d+ caracteres\) y un resumen del cambio, en una llamada aparte/);
    const text = readFileSync(dump, 'utf8');
    assert.ok(text.includes('===== REQUEST CHECK: PROMPT =====') && text.includes(ASK));
    assert.equal(calls.length, 0, 'a dry run sends nothing');

    reset({ request: { not_done: [NOT_DONE], unrequested: [] } });
    const json = JSON.parse((await cli(s, ['review', '--format', 'json', '--task', ASK])).out);
    assert.equal(json.request.status, 'checked');
    assert.equal(json.findings[0].category, 'not-done');
  } finally {
    s.done();
  }
});
