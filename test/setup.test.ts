import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { editYaml, loadConfig } from '../src/config.ts';
import { claudeHookIn, hookState, installGitHook, installHook, uninstallGitHook, uninstallHook } from '../src/hook.ts';
import { addLearning, loadLearnings } from '../src/learnings.ts';
import { answersFromFlags, apply, Cancelled, detect, plan, runSetup, type Detected, type Prompter } from '../src/setup.ts';
import { collectStatus, renderStatus } from '../src/status.ts';
import { onPath } from '../src/which.ts';

const BIN = fileURLToPath(new URL('../bin/tollbar.mjs', import.meta.url));
const probe = { claude: () => '2.0.0', ollama: async () => undefined };

function tmp(prefix: string): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function repo() {
  const t = tmp('tollbar-s-');
  const dir = join(t.dir, 'r');
  mkdirSync(dir);
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 't@t');
  sh('config', 'user.name', 't');
  sh('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'a.txt'), 'hola\n');
  sh('add', 'a.txt');
  sh('commit', '-q', '-m', 'init');
  return { dir, home: t.dir, sh, done: t.done };
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function fakeDet(over: Partial<Detected> = {}): Detected {
  return { cwd: '.', configPath: 'config.yml', config: {}, keys: {}, claude: '2.0.0', ...over };
}

/** Answers typed one by one; running out of answers is like closing the terminal. */
function scripted(answers: string[]) {
  const asked: string[] = [];
  const said: string[] = [];
  const prompter = (): Prompter => ({
    async ask(q) {
      asked.push(q);
      if (!answers.length) throw new Cancelled();
      return answers.shift()!;
    },
    say: (l) => void said.push(l),
    close() {},
  });
  return { asked, said, prompter };
}

test('config edits keep the person\'s comments, order and unknown keys', () => {
  const before = '# mi nota arriba\nai:\n  provider: claude-cli   # lo puse yo\n  model: haiku\n  verify: false # sin segunda pasada\nfoo: bar # clave desconocida\n';
  const out = editYaml(
    before,
    [
      { path: ['ai', 'provider'], value: 'claude-cli', comment: 'otro comentario' }, // unchanged: left exactly as written
      { path: ['ai', 'model'], value: 'sonnet' },
      { path: ['check_registry'], value: false, comment: 'no npm' },
      { path: ['hooks', 'pre_push'], value: 'ai' },
    ],
    { header: 'cabecera', sections: { hooks: 'sección' } },
  );
  assert.match(out, /^# mi nota arriba\n/);
  assert.match(out, /provider: claude-cli\s+# lo puse yo/);
  assert.match(out, /model: sonnet\n/);
  assert.match(out, /verify: false # sin segunda pasada/);
  assert.match(out, /foo: bar # clave desconocida/);
  assert.match(out, /check_registry: false # no npm/);
  assert.match(out, /# sección\nhooks:\n {2}pre_push: ai/);
  assert.doesNotMatch(out, /cabecera|otro comentario/, 'the header is only for new files');
  assert.ok(out.indexOf('foo: bar') < out.indexOf('check_registry'), 'new keys go after the existing ones');

  // A value that changes drops the old inline comment (it described the old value).
  const changed = editYaml(out, [
    { path: ['ai', 'provider'], value: 'none', comment: 'solo reglas' },
    { path: ['ai', 'model'], value: undefined },
  ]);
  assert.match(changed, /provider: none # solo reglas/);
  assert.doesNotMatch(changed, /lo puse yo|model:/);
  assert.match(changed, /# mi nota arriba/);

  const fresh = editYaml(undefined, [{ path: ['profile'], value: 'work', comment: 'p' }], { header: 'cabecera', footer: 'pie' });
  assert.match(fresh, /^# cabecera\n/);
  assert.match(fresh, /profile: work # p\n/);
  assert.match(fresh, /# pie\n$/);
  assert.equal(parse(fresh).profile, 'work');

  assert.doesNotMatch(editYaml('ai:\n  model: x\nb: 1\n', [{ path: ['ai', 'model'], value: undefined }]), /ai/, 'a section left empty goes');
  assert.match(editYaml('ai: { provider: none }\n', [{ path: ['ai', 'model'], value: 'm' }]), /model: m/);
  assert.throws(() => editYaml('ai: [\n', []), /No pude leer/);
  assert.throws(() => editYaml('- a\n- b\n', [{ path: ['x'], value: 1 }]), /no es una lista de claves/);
});

test('profiles decide npm lookups, where false alarms go and where the Claude Code hook lives', () => {
  const rows: Array<[string, boolean, string, boolean]> = [
    // profile, check_registry, learnings, Claude Code hook in settings.local.json
    ['personal', true, 'repo', false],
    ['work', false, 'local', true],
    ['ci', true, 'repo', false],
  ];
  for (const [profile, checkRegistry, learnings, local] of rows) {
    const det = fakeDet();
    const a = answersFromFlags({ profile }, det);
    const pl = plan(a, det);
    const cfg = parse(pl.configText);
    assert.equal(cfg.profile, profile);
    assert.equal(cfg.check_registry, checkRegistry, profile);
    assert.equal(cfg.learnings, learnings, profile);
    assert.equal(cfg.request_check, profile === 'work' ? false : undefined, 'at work the conversation with the agent is never read');
    assert.equal(a.claudeLocal, local, profile);
    if (profile === 'ci') {
      assert.equal(cfg.ai, undefined, 'ci: the AI comes from the workflow secret, the personal ai section is left alone');
      assert.deepEqual([a.prePush, a.claudeStop, a.workflow], ['off', 'off', true]);
      assert.match(pl.notes.join('\n'), /CLAUDE_CODE_OAUTH_TOKEN/);
    } else {
      assert.deepEqual(cfg.ai, { provider: 'claude-cli', model: 'sonnet' });
      assert.deepEqual([a.prePush, a.preCommit, a.claudeStop], ['ai', 'rules', 'rules']);
      assert.deepEqual(cfg.hooks, { pre_push: 'ai', pre_commit: 'rules', claude_stop: 'rules', agents: 'off' });
    }
    assert.match(pl.notes.join('\n'), /No estás dentro de un repo git/, 'outside a repo nothing is installed');
    assert.equal(pl.actions.length, 0);
  }

  // Leaving the work profile turns npm back on; a personal choice made by hand stays.
  const wasWork = fakeDet({ config: { profile: 'work', check_registry: false, learnings: 'local', request_check: false } });
  const back = plan(answersFromFlags({ profile: 'personal' }, wasWork), wasWork);
  assert.deepEqual([back.checkRegistry, back.learnings, back.requestCheck], [true, 'repo', undefined]);
  assert.equal(parse(back.configText).request_check, undefined);
  const byHand = fakeDet({ config: { profile: 'personal', check_registry: false, learnings: 'local', request_check: true } });
  const kept = plan(answersFromFlags({}, byHand), byHand);
  assert.deepEqual([kept.checkRegistry, kept.learnings, kept.requestCheck], [false, 'local', true]);

  // Nothing found on the machine: rules only, and no Claude Code hook.
  const bare = fakeDet({ claude: undefined });
  const a = answersFromFlags({}, bare);
  assert.deepEqual([a.ai?.provider, a.prePush, a.claudeStop], ['none', 'rules', 'off']);
});

test('flags: every answer without questions, and choices that cannot work are refused', () => {
  const det = fakeDet();
  const a = answersFromFlags({ profile: 'trabajo', ai: 'claude-cli', model: 'opus', hooks: 'pre-push:ai,claude-stop:rules,deploy', lang: 'en' }, det);
  assert.deepEqual(
    { profile: a.profile, ai: a.ai, prePush: a.prePush, claudeStop: a.claudeStop, deploy: a.deploy, lang: a.lang, local: a.claudeLocal },
    { profile: 'work', ai: { provider: 'claude-cli', model: 'opus', apiKeyEnv: undefined, baseUrl: undefined, command: undefined }, prePush: 'ai', claudeStop: 'rules', deploy: true, lang: 'en', local: true },
  );
  assert.equal(answersFromFlags({ hooks: 'claude:ia' }, det).claudeStop, 'ai');
  assert.equal(answersFromFlags({ hooks: 'none' }, det).prePush, 'off');
  assert.equal(answersFromFlags({ ai: 'none', hooks: 'pre-push:ai' }, det).prePush, 'rules', 'no AI: hooks run with rules');
  assert.deepEqual(
    (({ prePush, preCommit, claudeStop }) => ({ prePush, preCommit, claudeStop }))(answersFromFlags({ hooks: 'pre-commit' }, det)),
    { prePush: 'off', preCommit: 'rules', claudeStop: 'off' },
  );

  assert.throws(() => answersFromFlags({ ai: 'cli' }, det), /--command/);
  assert.throws(() => answersFromFlags({ ai: 'openai' }, det), /--model/);
  assert.throws(() => answersFromFlags({ ai: 'openai-compatible', model: 'x' }, det), /--base-url/);
  assert.throws(() => answersFromFlags({ ai: 'anthropic', 'api-key-env': 'sk-ant-api03-abc' }, det), /nunca la clave/);
  assert.throws(() => answersFromFlags({ ai: 'gpt' }, det), /no existe/);
  assert.throws(() => answersFromFlags({ hooks: 'pre-push,nope' }, det), /no entiende/);
  assert.throws(() => answersFromFlags({ hooks: 'none,pre-push' }, det), /va solo/);
  assert.throws(() => answersFromFlags({ profile: 'casa' }, det), /--profile/);
  assert.throws(() => answersFromFlags({ lang: 'pt' }, det), /--lang/);

  // Same provider: the current model and key variable stay. Another provider: the old tuning goes.
  const text = 'ai:\n  provider: anthropic\n  model: claude-haiku-5-5\n  effort: low\n  api_key_env: WORK_KEY\n';
  const d2 = fakeDet({ config: parse(text), configText: text });
  assert.deepEqual(answersFromFlags({ ai: 'anthropic' }, d2).ai, { provider: 'anthropic', model: 'claude-haiku-5-5', apiKeyEnv: 'WORK_KEY', baseUrl: undefined, command: undefined });
  assert.equal(plan(answersFromFlags({ ai: 'anthropic' }, d2), d2).configText.includes('effort: low'), true);
  const other = plan(answersFromFlags({ ai: 'openrouter', model: 'qwen/qwen3-coder' }, d2), d2).configText;
  assert.deepEqual(parse(other).ai, { provider: 'openrouter', model: 'qwen/qwen3-coder' });

  // The key itself is never asked for or written: only a variable name, and only when it isn't the default.
  const named = plan(answersFromFlags({ ai: 'openai', model: 'm', 'api-key-env': 'TEAM_OPENAI' }, det), det);
  assert.equal(parse(named.configText).ai.api_key_env, 'TEAM_OPENAI');
  const plain = plan(answersFromFlags({ ai: 'openai', model: 'm' }, det), det);
  assert.equal(parse(plain.configText).ai.api_key_env, undefined);
});

test('without a terminal and without --yes: shows the flags, exits 2, writes nothing', () => {
  const r = repo();
  try {
    const cfg = join(r.home, 'home', 'config.yml');
    const res = spawnSync(process.execPath, [BIN, 'setup'], { cwd: r.dir, input: '', encoding: 'utf8', env: { ...process.env, TOLLBAR_CONFIG: cfg, TOLLBAR_LANG: 'es' } });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stdout, /no hay una terminal/);
    assert.match(res.stdout, /tollbar setup --yes --profile work --ai claude-cli --hooks pre-push:ai,claude-stop:rules\n/);
    assert.match(res.stdout, /--print/);
    assert.equal(existsSync(cfg), false);
    assert.equal(existsSync(join(r.dir, '.git', 'hooks', 'pre-push')), false);
  } finally {
    r.done();
  }
});

test('setup --yes from the command line: --print changes nothing, then it writes the config and the hook', () => {
  const r = repo();
  try {
    const cfg = join(r.home, 'home', 'config.yml');
    const env = { ...process.env, TOLLBAR_CONFIG: cfg, TOLLBAR_LANG: 'en' };
    const args = ['setup', '--profile', 'work', '--ai', 'none', '--hooks', 'pre-push', '--lang', 'en'];
    const dry = spawnSync(process.execPath, [BIN, ...args, '--print'], { cwd: r.dir, input: '', encoding: 'utf8', env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /install\s+\.git[\\/]hooks[\\/]pre-push/);
    assert.match(dry.stdout, /nothing was written/);
    assert.equal(existsSync(cfg), false);

    const res = spawnSync(process.execPath, [BIN, ...args, '--yes'], { cwd: r.dir, input: '', encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr);
    const written = parse(readFileSync(cfg, 'utf8'));
    assert.equal(written.profile, 'work');
    assert.equal(written.ai.provider, 'none');
    assert.equal(written.check_registry, false);
    assert.equal(written.learnings, 'local');
    assert.equal(written.language, undefined, "the output is always English: no language setting is written");
    assert.match(readFileSync(join(r.dir, '.git', 'hooks', 'pre-push'), 'utf8'), /exec tollbar hook pre-push "\$@"/);
    assert.equal(r.sh('status', '--porcelain'), '', 'the work profile adds nothing to the repo');

    const again = spawnSync(process.execPath, [BIN, ...args, '--yes'], { cwd: r.dir, input: '', encoding: 'utf8', env });
    assert.match(again.stdout, /Nothing to change/);
  } finally {
    r.done();
  }
});

test('re-run: the questions start from the current setup, an unticked hook is removed, comments survive', async () => {
  const r = repo();
  const cfg = join(r.home, 'config.yml');
  writeFileSync(cfg, '# mi config\nbudget_usd_month: 4 # mi tope\n');
  try {
    await withEnv({ TOLLBAR_CONFIG: cfg, TOLLBAR_LANG: 'es' }, async () => {
      const out: string[] = [];
      const run = (answers: string[]) => {
        const s = scripted(answers);
        const done = runSetup({ cwd: r.dir, flags: {}, interactive: true, out: (l) => out.push(l), prompter: s.prompter, detect: (cwd) => detect(cwd, probe), test: async () => ({ ok: true, ms: 1200 }) });
        return { s, done };
      };

      // 1) work · Claude Code · test it: yes · push with AI and Claude Code with rules · language: Enter · go ahead: Enter
      const first = run(['2', '1', 's', '1:ia,2', '', '']);
      assert.equal(await first.done, 0);
      assert.ok(first.s.said.some((l) => /Probando la IA\.\.\. ok \(1,2 s\)/.test(l)));
      assert.match(readFileSync(join(r.dir, '.git', 'hooks', 'pre-push'), 'utf8'), /--ai/);
      assert.ok(first.s.asked.some((q) => q.includes('[1,2,3]')), 'a new setup suggests the commit hook too');
      assert.equal(hookState(r.dir).preCommit.state, 'none', 'unticked: not installed');
      assert.deepEqual(claudeHookIn(join(r.dir, '.claude', 'settings.local.json')), { ai: false, session: true });
      assert.equal(existsSync(join(r.dir, '.claude', 'settings.json')), false);

      // 2) Enter everywhere: the current answers are the defaults, so nothing changes (and nothing to confirm).
      const second = run(['', '', 'n', '', '']);
      assert.equal(await second.done, 0);
      assert.match(second.s.asked[0], /\[2\]/, 'profile: work');
      assert.match(second.s.asked[1], /\[1\]/, 'AI: Claude Code');
      assert.ok(second.s.asked.some((q) => q.includes('[1,2]')), 'both hooks ticked');
      assert.match(out.join('\n'), /No hay nada que cambiar/);

      // 3) only the push: the Claude Code hook goes.
      const third = run(['', '', 'n', '1', '', '']);
      assert.equal(await third.done, 0);
      assert.equal(claudeHookIn(join(r.dir, '.claude', 'settings.local.json')), undefined);
      assert.equal(hookState(r.dir).prePush.state, 'tollbar');

      const text = readFileSync(cfg, 'utf8');
      assert.match(text, /^# mi config\n/);
      assert.match(text, /budget_usd_month: 4 # mi tope/);
      assert.deepEqual(parse(text).hooks, { pre_push: 'ai', pre_commit: 'off', claude_stop: 'off', agents: 'off' });

      // Closing the terminal halfway: nothing is written.
      const before = readFileSync(cfg, 'utf8');
      const cut = run(['3']);
      assert.equal(await cut.done, 130);
      assert.equal(readFileSync(cfg, 'utf8'), before);
    });
  } finally {
    r.done();
  }
});

test('setup never overwrites a foreign pre-push hook and asks before using a core.hooksPath folder', async () => {
  const r = repo();
  try {
    const hook = join(r.dir, '.git', 'hooks', 'pre-push');
    writeFileSync(hook, '#!/bin/sh\nnpm test\n');
    const det = await detect(r.dir, probe);
    const foreign = plan(answersFromFlags({ hooks: 'pre-push' }, det), det);
    assert.equal(foreign.actions.filter((a) => a.kind === 'pre-push').length, 0);
    assert.match(foreign.notes.join('\n'), /no es de tollbar[\s\S]*tollbar hook pre-push --ai \|\| exit 1/);

    rmSync(hook);
    r.sh('config', 'core.hooksPath', '.husky');
    const det2 = await detect(r.dir, probe);
    const shared = plan(answersFromFlags({ hooks: 'pre-push' }, det2), det2);
    assert.equal(shared.actions.length, 0);
    assert.match(shared.notes.join('\n'), /core\.hooksPath \(\.husky\)[\s\S]*--allow-hooks-path/);
    const allowed = plan(answersFromFlags({ hooks: 'pre-push', 'allow-hooks-path': true }, det2), det2);
    assert.equal(allowed.actions.length, 1);
    assert.match(allowed.actions[0].path, /\.husky[\\/]pre-push$/);
  } finally {
    r.done();
  }
});

test('ci profile: adds the GitHub workflow once, never over someone else\'s', async () => {
  const r = repo();
  try {
    // apply() writes the personal config too: keep it in the temp folder.
    await withEnv({ TOLLBAR_CONFIG: join(r.home, 'config.yml') }, async () => {
      const det = await detect(r.dir, probe);
      const pl = plan(answersFromFlags({ profile: 'ci' }, det), det);
      assert.deepEqual(pl.actions.map((a) => a.kind), ['workflow']);
      assert.equal(apply(pl).failed, false);
      assert.equal(parse(readFileSync(join(r.home, 'config.yml'), 'utf8')).profile, 'ci');
      const wf = readFileSync(join(r.dir, '.github', 'workflows', 'tollbar.yml'), 'utf8');
      assert.match(wf, /uses: ernestojost\/tollbar@v0/);
      assert.doesNotMatch(wf, /^# Copy this file/);
      const again = await detect(r.dir, probe);
      assert.equal(plan(answersFromFlags({ profile: 'ci' }, again), again).actions.length, 0);
      writeFileSync(join(r.dir, '.github', 'workflows', 'tollbar.yml'), 'name: mine\n');
      const theirs = await detect(r.dir, probe);
      const p3 = plan(answersFromFlags({ profile: 'ci' }, theirs), theirs);
      assert.equal(p3.actions.length, 0);
      assert.match(p3.notes.join('\n'), /no es de tollbar/);
    });
  } finally {
    r.done();
  }
});

test('hook uninstall takes out only tollbar\'s entries', () => {
  const r = repo();
  try {
    installHook(r.dir, { ai: true, local: false });
    const p = join(r.dir, '.claude', 'settings.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    s.hooks.Stop[0].hooks.push({ type: 'command', command: 'npm run lint' });
    s.hooks.Stop.push({ matcher: '', hooks: [{ type: 'command', command: 'echo bye' }] });
    s.hooks.PreToolUse = [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }];
    s.permissions = { allow: ['Bash(ls)'] };
    writeFileSync(p, JSON.stringify(s));

    const u = uninstallHook(r.dir, { local: false });
    assert.deepEqual([u.removed, u.deleted], [2, false], 'Stop and SessionStart');
    const after = JSON.parse(readFileSync(p, 'utf8'));
    assert.deepEqual(after.hooks.Stop, [
      { hooks: [{ type: 'command', command: 'npm run lint' }] },
      { matcher: '', hooks: [{ type: 'command', command: 'echo bye' }] },
    ]);
    assert.deepEqual(after.hooks.PreToolUse, s.hooks.PreToolUse);
    assert.equal(after.hooks.SessionStart, undefined);
    assert.deepEqual(after.permissions, { allow: ['Bash(ls)'] });
    assert.equal(claudeHookIn(p), undefined);
    assert.equal(uninstallHook(r.dir, { local: false }).removed, 0, 'twice is fine');

    // A file that only had tollbar's hook is deleted.
    installHook(r.dir, { ai: false, local: true });
    const lp = join(r.dir, '.claude', 'settings.local.json');
    const ul = uninstallHook(r.dir, { local: true });
    assert.deepEqual([ul.removed, ul.deleted], [2, true]);
    assert.equal(existsSync(lp), false);

    // pre-push: tollbar's file goes; someone else's stays, even when it calls tollbar.
    installGitHook(r.dir, { ai: true });
    const g = uninstallGitHook(r.dir);
    assert.equal(g.removed, true);
    assert.equal(existsSync(g.path), false);
    const mine = '#!/bin/sh\nnpm test\ntollbar hook pre-push --ai || exit 1\n';
    writeFileSync(g.path, mine);
    const f = uninstallGitHook(r.dir);
    assert.deepEqual([f.removed, f.foreign, f.manual], [false, true, true]);
    assert.equal(readFileSync(g.path, 'utf8'), mine);
    assert.equal(hookState(r.dir).prePush.state, 'foreign');
  } finally {
    r.done();
  }
});

test('learnings: local keeps false alarms inside .git, and an untrusted repo file cannot move them back', async () => {
  const r = repo();
  const user = join(r.home, 'config.yml');
  writeFileSync(user, 'ai:\n  provider: none\nlearnings: local\n');
  try {
    await withEnv({ TOLLBAR_CONFIG: user, TOLLBAR_TRUST_FILE: join(r.home, 'trusted.json'), CI: undefined, GITHUB_ACTIONS: undefined }, () => {
      const cfg = loadConfig(r.dir);
      assert.equal(cfg.learningsFile, '.git/tollbar/learnings.md');
      assert.equal(cfg.learningsLocal, true);
      addLearning(r.dir, cfg.learningsFile, '- `a.js`: "x". no <!-- fp:abcdefabcdef -->');
      assert.ok(existsSync(join(r.dir, '.git', 'tollbar', 'learnings.md')));
      assert.equal(r.sh('status', '--porcelain'), '', 'nothing shows up in the repo');
      assert.ok(loadLearnings(r.dir, cfg.learningsFile).fingerprints.has('abcdefabcdef'));

      writeFileSync(join(r.dir, '.tollbar.yml'), 'learnings: repo\n');
      const pulled = loadConfig(r.dir);
      assert.equal(pulled.learningsLocal, true);
      assert.match(pulled.warnings[0], /learnings: repo/);
    });
    await withEnv({ TOLLBAR_CONFIG: user, CI: 'true' }, () => {
      assert.equal(loadConfig(r.dir).learningsLocal, false, 'CI has no clone to keep them in');
    });
  } finally {
    r.done();
  }
});

test('status: settings, AI, hooks and the deploy mark, in plain words', async () => {
  const r = repo();
  const user = join(r.home, 'config.yml');
  writeFileSync(user, 'profile: work\nai:\n  provider: none\ncheck_registry: false\nlearnings: local\nbudget_usd_month: 5\n');
  try {
    await withEnv({ TOLLBAR_CONFIG: user, TOLLBAR_USAGE_FILE: join(r.home, 'usage.json'), TOLLBAR_LANG: 'es', CI: undefined, GITHUB_ACTIONS: undefined }, async () => {
      installGitHook(r.dir, { ai: false });
      installHook(r.dir, { ai: false, local: true });
      r.sh('update-ref', 'refs/tollbar/last-deploy', 'HEAD');
      const s = await collectStatus(r.dir, { version: '9.9.9' });
      assert.equal(s.profile, 'work');
      assert.equal(s.ai?.provider, 'none');
      assert.equal(s.ai?.ok, true);
      assert.equal(s.checkRegistry, false);
      assert.equal(s.learnings?.local, true);
      assert.equal(s.repo?.prePush.state, 'tollbar');
      assert.equal(s.repo?.claude[0].local, true);
      assert.equal(s.repo?.deploy?.commitsSince, 0);
      assert.deepEqual(s.budget, { spentUsd: 0, capUsd: 5 });

      const text = renderStatus(s);
      assert.match(text, /^tollbar 9\.9\.9 · perfil: trabajo\n/);
      assert.match(text, /\.tollbar\.yml del repo: no hay/);
      assert.match(text, /IA {10}ninguna · solo reglas/);
      assert.match(text, /el código no sale de tu máquina/);
      assert.match(text, /npm público: no se consulta · falsas alarmas: dentro de \.git/);
      assert.match(text, /pre-push {10}activo, solo reglas/);
      assert.match(text, /Claude Code Stop {2}activo, solo reglas .*settings\.local\.json/);
      assert.match(text, /deploy marcado {4}[0-9a-f]{7} \(es el commit actual\)/);
      assert.match(text, /US\$0\.00 este mes en esta máquina · tope US\$5/);

      // An AI that was chosen but isn't there is a problem (exit code 1); one tollbar picked by itself is not.
      writeFileSync(user, 'ai:\n  provider: openai\n  model: m\n  api_key_env: TOLLBAR_TEST_MISSING_KEY\n');
      const broken = await collectStatus(r.dir, { version: '9.9.9' });
      assert.equal(broken.ai?.ok, false);
      assert.match(broken.problems.join('\n'), /TOLLBAR_TEST_MISSING_KEY no está definida/);
      assert.match(renderStatus(broken), /Algo no anda:/);
    });
  } finally {
    r.done();
  }
});

test('onPath finds commands (and Windows shims) without running them', () => {
  const d = tmp('tollbar-path-');
  try {
    writeFileSync(join(d.dir, 'tollbar.cmd'), '');
    assert.equal(onPath('tollbar', { PATH: d.dir, PATHEXT: '.EXE;.CMD' }, 'win32'), true);
    assert.equal(onPath('claude', { PATH: d.dir, PATHEXT: '.EXE;.CMD' }, 'win32'), false);
    writeFileSync(join(d.dir, 'codex'), '');
    assert.equal(onPath('codex', { PATH: d.dir }, 'linux'), true);
  } finally {
    d.done();
  }
});
