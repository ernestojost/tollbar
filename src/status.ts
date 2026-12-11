import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { spentThisMonth } from './budget.ts';
import { CONFIG_FILES, isCi, isTrusted, loadConfig, userConfigPath, type Config } from './config.ts';
import { DEPLOY_REF, git, repoRoot, verify } from './git.ts';
import { readHistory } from './history.ts';
import { agentHookIn, agentHooksPath, agentsState, claudeHookIn, hookState, type AgentTarget, type PrePushState } from './hook.ts';
import { destination, host } from './destination.ts';
import { PLUGIN_ID, pluginEnabled, readPluginBeat, settingsHookFor } from './plugin.ts';
import { requestAllowed } from './request.ts';
import { lang, t } from './i18n.ts';
import { claudeVersion, gitIgnores, modeLabel, ollamaModels, profileLabel, readUserConfig, testAi, testLine, workflowPath, workflowState } from './setup.ts';
import { compareVersions, onPath, tollbarInstalls } from './which.ts';

/**
 * `tollbar status`: the setup that applies in this repo, in plain words. It never calls the AI
 * (that costs money and time) unless asked with --check.
 */

export interface Status {
  version: string;
  profile?: string;
  language: string;
  personalConfig: { path: string; exists: boolean };
  repoConfig?: { file: string; trusted: boolean; ci: boolean };
  /** Settings from the repo's file that were not applied. */
  warnings: string[];
  ai?: {
    provider: string;
    model?: string;
    /** No ai.provider in any config: tollbar picked it by itself. */
    detected: boolean;
    /** Found without calling it (the command exists, the key variable is set, Ollama answers). */
    ok: boolean;
    detail: string;
    /** Where the code goes. */
    destination: string;
    check?: { ok: boolean; ms: number; error?: string };
  };
  checkRegistry?: boolean;
  learnings?: { file: string; local: boolean };
  gate?: string;
  budget?: { spentUsd: number; capUsd?: number };
  repo?: {
    root: string;
    prePush: PrePushState & { hooksPath?: string };
    preCommit: PrePushState & { hooksPath?: string };
    claude: Array<{ path: string; local: boolean; ai: boolean; session: boolean; ignored: boolean }>;
    /** Files with tollbar's block for other coding agents (AGENTS.md, or CLAUDE.md / GEMINI.md if put there). */
    agents: Array<{ path: string; ai: boolean; tracked: boolean; ignored: boolean }>;
    /** tollbar's Stop hook in a folder above the repo, or in the user's Claude Code settings. */
    claudeElsewhere: Array<{ path: string; ai: boolean; user: boolean }>;
    /** tollbar's Stop hook in Codex's and Cursor's hooks files (the project's or the user's). */
    agentHooks: Array<{ target: AgentTarget; path: string; ai: boolean; global: boolean }>;
    workflow?: { path: string; state: 'tollbar' | 'foreign' };
    deploy?: { sha: string; commitsSince: number };
    last?: { at: string; light: string; blocked: boolean; durationMs: number; source: string; ai: string | null };
    /**
     * Whether the Claude Code hook compares what was asked with what changed: on; rules (the hook has
     * no AI); setting (request_check: false); provider (auto, and the AI isn't Claude Code or local).
     */
    request?: 'on' | 'rules' | 'setting' | 'provider';
  };
  /**
   * The Claude Code plugin, when a settings file mentions it. version/ai/lastStart: from its last
   * session start (~/.tollbar/plugin.json). yields: this folder has tollbar's own Stop hook, which wins.
   */
  plugin?: { enabled: boolean; scope: 'local' | 'project' | 'user'; path: string; version?: string; ai?: boolean; lastStart?: string; yields: boolean };
  /** Anything broken. Non-empty means exit code 1. */
  problems: string[];
}

async function aiStatus(cfg: Config): Promise<NonNullable<Status['ai']>> {
  const ai = cfg.ai;
  const base = { provider: ai.provider, model: ai.model, detected: Boolean(ai.detected), destination: destination(cfg) };
  switch (ai.provider) {
    case 'none':
      return { ...base, ok: true, detail: ai.detected ? t('no encontré ninguna IA: revisa solo con reglas', 'no AI found: rules only') : t('solo reglas', 'rules only') };
    case 'claude-cli': {
      const v = claudeVersion();
      return { ...base, ok: Boolean(v), detail: v ? t(`Claude Code ${v} encontrado`, `Claude Code ${v} found`) : t('no encuentro el comando claude', "can't find the claude command") };
    }
    case 'cli': {
      const word = (ai.command ?? '').trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, '') ?? '';
      const ok = Boolean(word) && onPath(word);
      return { ...base, ok, detail: ok ? t(`"${word}" encontrado`, `"${word}" found`) : t(`no encuentro "${word}"`, `can't find "${word}"`) };
    }
    case 'ollama': {
      const models = await ollamaModels(ai.baseUrl);
      if (!models) return { ...base, ok: false, detail: t(`Ollama no responde en ${host(ai.baseUrl)} (ollama serve)`, `Ollama isn't answering on ${host(ai.baseUrl)} (ollama serve)`) };
      const has = models.some((m) => m === ai.model || m === `${ai.model}:latest`);
      return { ...base, ok: has, detail: has ? t('Ollama responde y tiene el modelo', 'Ollama answers and has the model') : t(`Ollama no tiene ${ai.model} (ollama pull ${ai.model})`, `Ollama doesn't have ${ai.model} (ollama pull ${ai.model})`) };
    }
    default: {
      const v = ai.apiKeyEnv;
      if (!v) return { ...base, ok: true, detail: t('sin variable de clave', 'no key variable') };
      const ok = Boolean(process.env[v]) || (v === 'ANTHROPIC_API_KEY' && Boolean(process.env.ANTHROPIC_AUTH_TOKEN));
      return { ...base, ok, detail: ok ? t(`${v} definida`, `${v} set`) : t(`${v} no está definida`, `${v} is not set`) };
    }
  }
}

/** tollbar's Stop hook in folders above the repo (a workspace with many repos) or in the user's settings. */
function claudeElsewhere(root: string): NonNullable<Status['repo']>['claudeElsewhere'] {
  const out: NonNullable<Status['repo']>['claudeElsewhere'] = [];
  const userDir = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
  const seen = new Set<string>();
  const look = (p: string) => {
    if (seen.has(p)) return;
    seen.add(p);
    const h = claudeHookIn(p);
    if (h) out.push({ path: p, ai: h.ai, user: dirname(p) === userDir });
  };
  let dir = dirname(resolve(root));
  for (;;) {
    look(join(dir, '.claude', 'settings.json'));
    look(join(dir, '.claude', 'settings.local.json'));
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  look(join(userDir, 'settings.json'));
  return out;
}

function repoStatus(root: string): NonNullable<Status['repo']> {
  const h = hookState(root);
  const deploySha = verify(root, DEPLOY_REF);
  const last = readHistory(root).at(-1);
  const wf = workflowState(root);
  return {
    root: resolve(root),
    prePush: { ...h.prePush, hooksPath: h.hooksPath },
    preCommit: { ...h.preCommit, hooksPath: h.hooksPath },
    claude: h.claude.map((c) => ({ ...c, ignored: gitIgnores(root, c.local ? '.claude/settings.local.json' : '.claude/settings.json') })),
    claudeElsewhere: claudeElsewhere(root),
    agentHooks: (['codex', 'cursor'] as const).flatMap((target) =>
      [false, true].flatMap((global) => {
        const path = agentHooksPath(target, root, global);
        const h = agentHookIn(target, path);
        return h ? [{ target, path, ai: h.ai, global }] : [];
      }),
    ),
    agents: [undefined, 'CLAUDE.md', 'GEMINI.md']
      .map((f) => agentsState(root, f))
      .filter((a) => a.state === 'tollbar')
      .map((a) => ({ path: a.path, ai: a.ai, tracked: a.tracked, ignored: a.ignored })),
    workflow: wf ? { path: workflowPath(root), state: wf } : undefined,
    deploy: deploySha ? { sha: deploySha.slice(0, 7), commitsSince: Number(git(root, ['rev-list', '--count', `${deploySha}..HEAD`], true).trim() || 0) } : undefined,
    last: last ? { at: last.at, light: last.light, blocked: last.blocked, durationMs: last.durationMs, source: last.source, ai: last.ai } : undefined,
  };
}

export async function collectStatus(cwd: string, opts: { version: string; check?: boolean }): Promise<Status> {
  const problems: string[] = [];
  let root: string | undefined;
  try {
    root = repoRoot(cwd);
  } catch {
    // outside a repo: personal settings only
  }
  const path = userConfigPath();
  const s: Status = { version: opts.version, language: lang(), personalConfig: { path, exists: existsSync(path) }, warnings: [], problems };
  try {
    const p = readUserConfig(path).config.profile;
    if (typeof p === 'string') s.profile = p;
  } catch (err) {
    problems.push((err as Error).message);
  }
  const base = root ?? cwd;
  const file = CONFIG_FILES.find((f) => existsSync(join(base, f)));
  if (file) s.repoConfig = { file, trusted: isTrusted(base, readFileSync(join(base, file), 'utf8')), ci: isCi() };

  let cfg: Config | undefined;
  try {
    cfg = loadConfig(base);
  } catch (err) {
    problems.push((err as Error).message);
  }
  if (cfg) {
    s.language = cfg.language;
    s.warnings = cfg.warnings;
    s.checkRegistry = cfg.checkRegistry;
    s.learnings = { file: cfg.learningsFile, local: cfg.learningsLocal };
    s.gate = cfg.gate;
    s.budget = { spentUsd: spentThisMonth(), capUsd: cfg.budgetUsdMonth };
    s.ai = await aiStatus(cfg);
    if (!s.ai.ok && !s.ai.detected) {
      problems.push(t(`La IA configurada (${cfg.ai.provider}) no está disponible: ${s.ai.detail}. Hasta que lo esté, tollbar revisa solo con reglas.`, `The configured AI (${cfg.ai.provider}) is not available: ${s.ai.detail}. Until it is, tollbar reviews with rules only.`));
    }
    if (opts.check && cfg.ai.provider !== 'none') {
      s.ai.check = await testAi(cfg.ai);
      if (!s.ai.check.ok) problems.push(t(`La prueba de la IA ${testLine(s.ai.check, cfg.ai.provider)}`, `The AI test ${testLine(s.ai.check, cfg.ai.provider)}`));
    }
  }
  // Several installs (an old global one and a newer one): the hooks may run the old one.
  const installs = tollbarInstalls();
  const older = installs.filter((i) => i.version && compareVersions(i.version, opts.version) < 0);
  if (older.length || new Set(installs.map((i) => i.version ?? '?')).size > 1) {
    const list = installs.map((i) => `${i.path} (${i.version ?? t('versión desconocida', 'unknown version')})`).join(', ');
    problems.push(
      t(
        `Hay ${installs.length === 1 ? 'una instalación vieja' : `${installs.length} instalaciones`} de tollbar: ${list}. Los hooks pueden estar corriendo una vieja (según qué PATH vea cada programa). Actualizá: npm install -g @ernestojost/tollbar@latest, y borrá las que sobren.`,
        `There ${installs.length === 1 ? 'is an old tollbar install' : `are ${installs.length} tollbar installs`}: ${list}. Hooks may be running an old one (it depends on the PATH each program sees). Update: npm install -g @ernestojost/tollbar@latest, and remove the extra ones.`,
      ),
    );
  }
  const pl = pluginEnabled(root ?? cwd);
  if (pl) {
    const beat = readPluginBeat();
    s.plugin = { ...pl, version: beat?.plugin, ai: beat?.ai, lastStart: beat?.at, yields: Boolean(settingsHookFor(root ?? cwd)) };
  }
  const pluginReviews = Boolean(s.plugin?.enabled && !s.plugin.yields);
  if (root) {
    s.repo = repoStatus(root);
    const claudeHooks = [...s.repo.claude, ...s.repo.claudeElsewhere, ...(pluginReviews ? [{ ai: Boolean(s.plugin?.ai) }] : [])];
    if (claudeHooks.length && cfg) {
      s.repo.request = !claudeHooks.some((c) => c.ai)
        ? 'rules'
        : cfg.requestCheck === 'off'
          ? 'setting'
          : requestAllowed(cfg, 'transcript')
            ? 'on'
            : 'provider';
    }
    const hooked = s.repo.prePush.state === 'tollbar' || s.repo.preCommit.state === 'tollbar' || s.repo.prePush.manual || s.repo.preCommit.manual || s.repo.claude.length > 0 || s.repo.agents.length > 0 || s.repo.agentHooks.length > 0 || pluginReviews;
    if (hooked && !onPath('tollbar')) {
      problems.push(
        t(
          'Hay hooks de tollbar instalados, pero el comando tollbar no está en el PATH: no van a correr (el pre-push deja pasar sin revisar). Instalalo: npm install -g @ernestojost/tollbar',
          "tollbar hooks are installed, but the tollbar command isn't on the PATH: they won't run (pre-push lets pushes through unreviewed). Install it: npm install -g @ernestojost/tollbar",
        ),
      );
    }
  }
  return s;
}

function when(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  const day = (x: Date) => `${x.getFullYear()}-${two(x.getMonth() + 1)}-${two(x.getDate())}`;
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day(d) === day(now)) return `${t('hoy', 'today')} ${hm}`;
  if (day(d) === day(yesterday)) return `${t('ayer', 'yesterday')} ${hm}`;
  return `${day(d)} ${hm}`;
}

/** What `status` says about the Claude Code plugin, or nothing when no settings file mentions it. */
function pluginLines(s: Status): string[] {
  const p = s.plugin;
  if (!p) return [];
  if (!p.enabled) {
    return [
      p.scope === 'user'
        ? t(`plugin ${PLUGIN_ID} instalado pero apagado (${p.path})`, `plugin ${PLUGIN_ID} installed but turned off (${p.path})`)
        : t(`plugin apagado en esta carpeta (${p.path})`, `plugin turned off in this folder (${p.path})`),
    ];
  }
  if (p.yields) return [t('el plugin también está activo: acá se hace a un lado y revisa este hook', 'the plugin is on too: here it steps aside, this hook does the review')];
  if (!p.version) return [t(`plugin ${PLUGIN_ID} activo; arranca con tu próxima sesión de Claude Code`, `plugin ${PLUGIN_ID} enabled; it starts with your next Claude Code session`)];
  const where = p.scope === 'user' ? t('para todos tus proyectos', 'for all your projects') : t('en esta carpeta', 'in this folder');
  return [t(`activo ${where}, ${modeLabel(Boolean(p.ai))} (plugin ${PLUGIN_ID} ${p.version})`, `on ${where}, ${modeLabel(Boolean(p.ai))} (plugin ${PLUGIN_ID} ${p.version})`)];
}

export function renderStatus(s: Status): string {
  const col = (label: string) => label.padEnd(12);
  const sub = (label: string) => label.padEnd(18);
  const out: string[] = [];
  const rel = (p: string) => (s.repo ? relative(s.repo.root, p) || p : p);
  out.push(`tollbar ${s.version} · ${t('perfil', 'profile')}: ${profileLabel(s.profile)}`);

  out.push(`${col('Config')}${s.personalConfig.path}${s.personalConfig.exists ? '' : t('   (no existe: tollbar setup la crea)', '   (missing: tollbar setup creates it)')}`);
  const rc = s.repoConfig;
  out.push(
    col('') +
      (rc
        ? `${rc.file} ${t('del repo', 'in the repo')}: ${rc.ci ? t('en CI vale entero', 'applies in full in CI') : rc.trusted ? t('confiable (tollbar trust)', 'trusted (tollbar trust)') : t('no marcado como confiable (no puede elegir la IA ni prender npm)', "not trusted (it can't pick the AI or turn npm back on)")}`
        : t('.tollbar.yml del repo: no hay', "repo's .tollbar.yml: none")),
  );
  for (const w of s.warnings) out.push(col('') + w);

  if (s.ai) {
    const ai = s.ai;
    const name = ai.provider === 'none' ? t('ninguna', 'none') : `${ai.provider}${ai.model ? ` (${ai.model})` : ''}`;
    const auto = ai.detected && ai.provider !== 'none' ? t(' · elegida sola (no hay ai.provider en la config)', ' · picked by itself (no ai.provider in the settings)') : '';
    const check = ai.check ? ` · ${t('probada ahora', 'tested now')}: ${testLine(ai.check, ai.provider)}` : ai.provider !== 'none' ? t('   [--check para probarla]', '   [--check to test it]') : '';
    out.push(`${col(t('IA', 'AI'))}${name} · ${ai.detail}${auto}${check}`);
    out.push(
      col(t('Privacidad', 'Privacy')) +
        (ai.provider === 'none' ? t('el código no sale de tu máquina (no hay IA)', "code doesn't leave your machine (no AI)") : `${t('el código va solo a', 'code only goes to')}: ${ai.destination}`),
    );
    const npm = s.checkRegistry ? t('npm público: se consultan los nombres de los paquetes importados', 'public npm: imported package names are looked up') : t('npm público: no se consulta', 'public npm: not queried');
    const fp = s.learnings?.local ? t('falsas alarmas: dentro de .git (fuera del repo)', 'false alarms: inside .git (out of the repo)') : t(`falsas alarmas: ${s.learnings?.file} (en el repo)`, `false alarms: ${s.learnings?.file} (in the repo)`);
    out.push(`${col('')}${npm} · ${fp}`);
    out.push(
      col('Gate') +
        (s.gate === 'none'
          ? t('none: tollbar review no corta solo (usá --gate) · los hooks frenan major o peor (el de commit, solo critical)', 'none: tollbar review never fails by itself (use --gate) · hooks stop major or worse (the commit one, critical only)')
          : t(`${s.gate}: tollbar review sale con código 2 si hay algo ${s.gate} o peor · los hooks frenan major o peor (el de commit, solo critical)`, `${s.gate}: tollbar review exits 2 on ${s.gate} or worse · hooks stop major or worse (the commit one, critical only)`)),
    );
  }

  const r = s.repo;
  if (!r) {
    out.push(`${col(t('Este repo', 'This repo'))}${t('no estás dentro de un repo git', "you're not inside a git repo")}`);
    for (const [i, l] of pluginLines(s).entries()) out.push(`${col('')}${sub(i ? '' : 'Claude Code Stop')}${l}`);
  } else {
    out.push(`${col(t('Este repo', 'This repo'))}${r.root}`);
    const gitHookText = (g: typeof r.prePush) =>
      g.state === 'none'
        ? t('no instalado', 'not installed')
        : g.state === 'tollbar'
          ? `${t('activo', 'on')}, ${modeLabel(g.ai).padEnd(12)} (${rel(g.path)}, ${g.hooksPath ? `core.hooksPath: ${g.hooksPath}` : t('no se commitea', 'never committed')})`
          : g.via
            ? `${t('activo', 'on')}, ${modeLabel(g.ai).padEnd(12)} (${t('a través de', 'through')} ${g.via})`
            : g.manual
            ? t(`un hook tuyo que llama a tollbar (${rel(g.path)})`, `a hook of yours that calls tollbar (${rel(g.path)})`)
            : t(`hay un hook que no es de tollbar; tollbar no corre ahí (${rel(g.path)})`, `there's a hook that isn't tollbar's; tollbar doesn't run there (${rel(g.path)})`);
    out.push(`${col('')}${sub('pre-push')}${gitHookText(r.prePush)}`);
    out.push(`${col('')}${sub('pre-commit')}${gitHookText(r.preCommit)}`);
    const claudeLines: string[] = r.claude.map((c) => {
      const git = c.ignored ? t('ignorado por git', 'ignored by git') : c.local ? t('ojo: git no lo ignora', "careful: git doesn't ignore it") : t('va con el repo si lo commiteás', 'goes with the repo if you commit it');
      return `${t('activo', 'on')}, ${modeLabel(c.ai).padEnd(12)} (${rel(c.path)}, ${git})`;
    });
    for (const c of r.claudeElsewhere) {
      claudeLines.push(
        c.user
          ? t(`activo para todos tus proyectos, ${modeLabel(c.ai)} (${c.path})`, `on for all your projects, ${modeLabel(c.ai)} (${c.path})`)
          : t(`activo desde una carpeta de arriba, ${modeLabel(c.ai)} (${c.path}: vale si abrís Claude Code ahí)`, `on from a folder above, ${modeLabel(c.ai)} (${c.path}: applies when Claude Code is opened there)`),
      );
    }
    // The plugin's line goes first when it is the one reviewing, after tollbar's own hooks when it steps aside.
    const plugin = pluginLines(s);
    if (s.plugin?.yields) claudeLines.push(...plugin);
    else claudeLines.unshift(...plugin);
    if (!claudeLines.length) claudeLines.push(t('no instalado', 'not installed'));
    if (r.claude.some((c) => !c.session)) {
      claudeLines.push(
        t(
          'instalado con una versión vieja: solo ve lo que queda sin commitear. tollbar hook install (o tollbar setup) lo pone al día',
          'installed by an older version: it only sees uncommitted work. tollbar hook install (or tollbar setup) updates it',
        ),
      );
    }
    if (r.claude.length > 1) claudeLines.push(t('está en los dos archivos y revisaría dos veces: tollbar setup lo ordena', 'it is in both files and would review twice: tollbar setup sorts it out'));
    for (const [i, l] of claudeLines.entries()) out.push(`${col('')}${sub(i ? '' : 'Claude Code Stop')}${l}`);
    if (r.request) {
      const text = {
        on: t(
          `activo (hook con IA; la conversación va solo a ${s.ai?.destination ?? 'tu IA'})`,
          `on (Stop hook with AI; the conversation only goes to ${s.ai?.destination ?? 'your AI'})`,
        ),
        rules: t('apagado (el hook corre solo reglas: tollbar hook install --ai)', 'off (the Stop hook runs rules only: tollbar hook install --ai)'),
        setting: t('apagado (request_check: false)', 'off (request_check: false)'),
        provider: t(
          'apagado (la IA no es Claude Code ni un modelo local: request_check: true lo prende)',
          "off (the AI isn't Claude Code or a local model: request_check: true turns it on)",
        ),
      }[r.request];
      out.push(`${col('')}${sub(t('lo pedido', 'request check'))}${text}`);
    }
    const agentLines = r.agents.map((a) => {
      const git = a.ignored ? t('ignorado por git', 'ignored by git') : t('va con el repo si lo commiteás', 'goes with the repo if you commit it');
      return `${t('activo', 'on')}, ${modeLabel(a.ai).padEnd(12)} (${rel(a.path)}, ${git})`;
    });
    for (const h of r.agentHooks) {
      const name = h.target === 'codex' ? 'Codex' : 'Cursor';
      agentLines.push(
        h.global
          ? t(`hook de ${name} activo para todos tus proyectos, ${modeLabel(h.ai)} (${h.path})`, `${name} hook on for all your projects, ${modeLabel(h.ai)} (${h.path})`)
          : t(`hook de ${name} activo, ${modeLabel(h.ai)} (${rel(h.path)})`, `${name} hook on, ${modeLabel(h.ai)} (${rel(h.path)})`),
      );
    }
    if (!agentLines.length) agentLines.push(t('no instalado (tollbar hook install --codex o --cursor, o el bloque de AGENTS.md)', 'not installed (tollbar hook install --codex or --cursor, or the AGENTS.md block)'));
    for (const [i, l] of agentLines.entries()) out.push(`${col('')}${sub(i ? '' : t('otros agentes', 'other agents'))}${l}`);
    if (r.workflow) out.push(`${col('')}${sub('GitHub Actions')}${r.workflow.state === 'tollbar' ? rel(r.workflow.path) : t(`${rel(r.workflow.path)} existe pero no es de tollbar`, `${rel(r.workflow.path)} exists but isn't tollbar's`)}`);
    const dep = r.deploy
      ? `${r.deploy.sha} (${r.deploy.commitsSince ? t(`${r.deploy.commitsSince} commits después`, `${r.deploy.commitsSince} commits since`) : t('es el commit actual', "it's the current commit")})`
      : t('no (tollbar mark-deploy después de deployar)', 'no (tollbar mark-deploy after deploying)');
    out.push(`${col('')}${sub(t('deploy marcado', 'deploy marked'))}${dep}`);
  }

  if (s.budget) {
    const cap = s.budget.capUsd !== undefined ? t(`tope US$${s.budget.capUsd}`, `cap US$${s.budget.capUsd}`) : t('sin tope', 'no cap');
    out.push(`${col(t('Gasto', 'Spend'))}US$${s.budget.spentUsd.toFixed(2)} ${t('este mes en esta máquina', 'this month on this machine')} · ${cap}`);
  }
  if (r?.last) {
    const l = r.last;
    const verdict = l.blocked ? t('BLOQUEÓ', 'BLOCKED') : l.light === 'green' ? 'OK' : t('REVISAR', 'REVIEW');
    const source = l.source === 'cli' ? t('a mano', 'by hand') : l.source === 'hook' ? 'Claude Code' : l.source;
    out.push(`${col(t('Última', 'Last run'))}${when(l.at)} · ${verdict} · ${Math.round(l.durationMs / 1000)} s · ${source}${l.ai ? '' : t(' · sin IA', ' · no AI')}`);
  }

  if (s.problems.length) out.push('', t('Algo no anda:', 'Something is wrong:'), ...s.problems.map((p) => `  - ${p}`));
  out.push(t('Cambiar algo: tollbar setup', 'To change something: tollbar setup'));
  return out.join('\n');
}
