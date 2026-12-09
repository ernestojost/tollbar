import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { editYaml, PROVIDER_DEFAULTS, PROVIDERS, userConfigPath, type AiConfig, type ConfigEdit, type ProviderName } from './config.ts';
import { git, repoRoot } from './git.ts';
import { claudeSettingsPath, foreignHookHelp, hookState, installAgents, installGitHook, installHook, uninstallAgents, uninstallGitHook, uninstallHook, type HookState } from './hook.ts';
import { lang, setLang, t, type Lang } from './i18n.ts';
import { pluginEnabled, readPluginBeat } from './plugin.ts';
import { makeDriver } from './llm.ts';
import { resolveCommand } from './which.ts';

/**
 * `tollbar setup`: asks how tollbar will be used (at most 4 numbered questions, one per line, so it
 * works the same in PowerShell 5.1, cmd, Git Bash and any Unix terminal) or takes the answers as flags
 * (--yes), then writes the personal config and installs or removes the hooks in the current repo.
 * Pieces: detect() reads the machine, answersFromFlags()/askAnswers() decide, plan() is pure, apply() writes.
 */

export const PROFILES = ['personal', 'work', 'ci'] as const;
export type Profile = (typeof PROFILES)[number];
export type HookMode = 'ai' | 'rules' | 'off';

export const KEY_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY'] as const;
const API_PROVIDERS: ProviderName[] = ['anthropic', 'openai', 'openrouter', 'gemini', 'openai-compatible'];
const NEEDS_MODEL: ProviderName[] = ['openai', 'openrouter', 'gemini', 'ollama', 'openai-compatible'];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOCAL_SETTINGS = '.claude/settings.local.json';

export interface AiChoice {
  provider: ProviderName;
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  command?: string;
}

export interface Answers {
  profile: Profile;
  /** undefined: leave the personal `ai` section as it is (profile ci: in GitHub the AI comes from the secret). */
  ai?: AiChoice;
  prePush: HookMode;
  /** git pre-commit hook: rules only by default, it stops what must never reach the history. */
  preCommit: HookMode;
  claudeStop: HookMode;
  /** tollbar's block in AGENTS.md, for Codex, Cursor, Copilot and other agents that read it. */
  agents: HookMode;
  /** The Claude Code hook goes to .claude/settings.local.json (always with the work profile). */
  claudeLocal: boolean;
  /** Add .github/workflows/tollbar.yml (profile ci). */
  workflow: boolean;
  /** Print the lines for a deploy script (nothing is installed). */
  deploy: boolean;
  lang: Lang;
  /** Install the git hooks even though core.hooksPath sends them to a shared folder. */
  allowHooksPath: boolean;
}

export interface Detected {
  cwd: string;
  /** The git repo setup runs in, if any. */
  root?: string;
  configPath: string;
  /** The personal config as it is now (undefined: no file yet). */
  configText?: string;
  config: Record<string, any>;
  /** Claude Code version, when the `claude` command runs. */
  claude?: string;
  /** Which API key variables are defined (only whether they are, never their value). */
  keys: Record<string, boolean>;
  /** Models Ollama has, when it answers on localhost. */
  ollama?: string[];
  hooks?: HookState;
  /** git already ignores .claude/settings.local.json in this repo. */
  localIgnored?: boolean;
  /** .git/info/exclude of this clone. */
  excludePath?: string;
  /** .github/workflows/tollbar.yml: tollbar's, someone else's, or not there. */
  workflow?: 'tollbar' | 'foreign';
  /** The Claude Code plugin (tollbar@tollbar), when a settings file for this folder mentions it. */
  plugin?: { enabled: boolean; ai?: boolean };
}

// ---------------------------------------------------------------------------
// Looking at the machine

export function claudeVersion(): string | undefined {
  const { cmd, args } = resolveCommand('claude');
  const r = spawnSync(cmd, [...args, '--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true, shell: false });
  if (r.status !== 0) return undefined;
  return /\d+\.\d+(?:\.\d+)?/.exec(r.stdout ?? '')?.[0] ?? 'ok';
}

/** Models of a running Ollama (undefined when it doesn't answer). */
export async function ollamaModels(base = 'http://localhost:11434'): Promise<string[] | undefined> {
  const root = base.replace(/\/+$/, '').replace(/\/v1$/, '');
  try {
    const res = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return undefined;
    const j: any = await res.json();
    return (Array.isArray(j?.models) ? j.models : []).map((m: any) => String(m?.name ?? m?.model ?? '')).filter(Boolean);
  } catch {
    return undefined;
  }
}

export function readUserConfig(path = userConfigPath()): { text?: string; config: Record<string, any> } {
  if (!existsSync(path)) return { config: {} };
  const text = readFileSync(path, 'utf8');
  let config: unknown;
  try {
    config = parse(text) ?? {};
  } catch (err) {
    throw new Error(t(`No pude leer ${path}: ${(err as Error).message}. Arreglalo a mano (o borralo) y volvé a correr tollbar setup.`, `Couldn't read ${path}: ${(err as Error).message}. Fix it by hand (or delete it) and run tollbar setup again.`));
  }
  if (typeof config !== 'object' || Array.isArray(config)) throw new Error(t(`${path} no es una lista de claves (clave: valor); no lo toco.`, `${path} is not a list of keys (key: value); leaving it alone.`));
  return { text, config: config as Record<string, any> };
}

export function gitIgnores(root: string, rel: string): boolean {
  return spawnSync('git', ['check-ignore', '-q', rel], { cwd: root, stdio: 'ignore', windowsHide: true }).status === 0;
}

export function workflowPath(root: string): string {
  return join(root, '.github', 'workflows', 'tollbar.yml');
}

export function workflowState(root: string): 'tollbar' | 'foreign' | undefined {
  const p = workflowPath(root);
  if (!existsSync(p)) return undefined;
  return /ernestojost\/tollbar|tollbar(\.mjs)? github/.test(readFileSync(p, 'utf8')) ? 'tollbar' : 'foreign';
}

/** How the AIs on the machine are found (replaceable in tests). */
export interface Probe {
  claude: () => string | undefined;
  ollama: () => Promise<string[] | undefined>;
}

export async function detect(cwd: string, probe: Probe = { claude: claudeVersion, ollama: () => ollamaModels() }): Promise<Detected> {
  let root: string | undefined;
  try {
    root = repoRoot(cwd);
  } catch {
    // not in a repo: only the personal config can be written
  }
  const configPath = userConfigPath();
  const { text, config } = readUserConfig(configPath);
  const ollama = await probe.ollama();
  return {
    cwd,
    root,
    configPath,
    configText: text,
    config,
    claude: probe.claude(),
    keys: Object.fromEntries(KEY_VARS.map((k) => [k, Boolean(process.env[k])])),
    ollama,
    hooks: root ? hookState(root) : undefined,
    localIgnored: root ? gitIgnores(root, LOCAL_SETTINGS) : undefined,
    excludePath: root ? resolve(root, git(root, ['rev-parse', '--git-path', 'info/exclude']).trim()) : undefined,
    workflow: root ? workflowState(root) : undefined,
    plugin: pluginState(root ?? cwd),
  };
}

function pluginState(dir: string): Detected['plugin'] {
  const p = pluginEnabled(dir);
  return p ? { enabled: p.enabled, ai: p.enabled ? readPluginBeat()?.ai : undefined } : undefined;
}

// ---------------------------------------------------------------------------
// Defaults: what is set up now, else what the profile suggests

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function currentAi(config: Record<string, any>): AiChoice | undefined {
  const ai = config.ai;
  if (!ai || typeof ai !== 'object' || !(PROVIDERS as readonly string[]).includes(ai.provider)) return undefined;
  return { provider: ai.provider, model: str(ai.model), apiKeyEnv: str(ai.api_key_env), baseUrl: str(ai.base_url), command: str(ai.command) };
}

function currentProfile(det: Detected): Profile | undefined {
  return (PROFILES as readonly string[]).includes(det.config.profile) ? det.config.profile : undefined;
}

function defaultModel(provider: ProviderName, det: Detected): string | undefined {
  return PROVIDER_DEFAULTS[provider]?.model ?? (provider === 'ollama' ? det.ollama?.[0] : undefined);
}

export function defaultAi(det: Detected): AiChoice {
  const cur = currentAi(det.config);
  if (cur) return cur;
  if (det.claude) return { provider: 'claude-cli', model: 'sonnet' };
  if (det.keys.ANTHROPIC_API_KEY) return { provider: 'anthropic', model: defaultModel('anthropic', det) };
  if (det.ollama?.length) return { provider: 'ollama', model: det.ollama[0] };
  return { provider: 'none' };
}

function asMode(v: unknown): HookMode | undefined {
  return v === 'ai' || v === 'rules' || v === 'off' ? v : undefined;
}

/** The hooks tollbar has in this repo right now (undefined when there are none). */
function installedHooks(det: Detected): { prePush: HookMode; preCommit: HookMode; claudeStop: HookMode; agents: HookMode; claudeLocal: boolean } | undefined {
  const h = det.hooks;
  if (!h) return undefined;
  const mode = (g: { state: string; ai: boolean }): HookMode => (g.state === 'tollbar' ? (g.ai ? 'ai' : 'rules') : 'off');
  const prePush = mode(h.prePush);
  const preCommit = mode(h.preCommit);
  const agents = h.agents ? mode(h.agents) : 'off';
  const c = h.claude.find((x) => x.local) ?? h.claude[0];
  if (prePush === 'off' && preCommit === 'off' && agents === 'off' && !c) return undefined;
  return { prePush, preCommit, claudeStop: c ? (c.ai ? 'ai' : 'rules') : 'off', agents, claudeLocal: Boolean(c?.local) };
}

type HookAnswers = Pick<Answers, 'prePush' | 'preCommit' | 'claudeStop' | 'agents' | 'claudeLocal' | 'workflow' | 'deploy'>;

export function defaultHooks(profile: Profile, ai: AiChoice | undefined, det: Detected): HookAnswers {
  if (profile === 'ci') return { prePush: 'off', preCommit: 'off', claudeStop: 'off', agents: 'off', claudeLocal: false, workflow: true, deploy: false };
  const withAi = Boolean(ai && ai.provider !== 'none');
  const installed = installedHooks(det);
  const pref = det.config.hooks && typeof det.config.hooks === 'object' && currentProfile(det) !== 'ci' ? det.config.hooks : undefined;
  let prePush: HookMode;
  let preCommit: HookMode;
  let claudeStop: HookMode;
  let agents: HookMode;
  if (installed) ({ prePush, preCommit, claudeStop, agents } = installed);
  else if (pref) {
    prePush = asMode(pref.pre_push) ?? 'off';
    preCommit = asMode(pref.pre_commit) ?? 'off';
    claudeStop = asMode(pref.claude_stop) ?? 'off';
    agents = asMode(pref.agents) ?? 'off';
  } else {
    prePush = withAi ? 'ai' : 'rules';
    preCommit = 'rules';
    // The plugin already reviews every repo: no hook here unless asked for (--hooks claude-stop:...).
    claudeStop = det.claude && !det.plugin?.enabled ? 'rules' : 'off';
    // Only where agents already read an AGENTS.md, and never on a work machine (it goes with the repo).
    agents = profile === 'personal' && det.hooks?.agents?.exists ? 'rules' : 'off';
  }
  return {
    prePush: !withAi && prePush === 'ai' ? 'rules' : prePush,
    preCommit: !withAi && preCommit === 'ai' ? 'rules' : preCommit,
    claudeStop: !withAi && claudeStop === 'ai' ? 'rules' : claudeStop,
    agents: !withAi && agents === 'ai' ? 'rules' : agents,
    claudeLocal: profile === 'work' || Boolean(installed?.claudeLocal),
    workflow: false,
    deploy: false,
  };
}

function defaultLang(_det: Detected): Lang {
  return lang();
}

// ---------------------------------------------------------------------------
// Answers from flags (coding agents, CI, scripts)

export interface SetupFlags {
  profile?: string;
  ai?: string;
  model?: string;
  'api-key-env'?: string;
  'base-url'?: string;
  command?: string;
  hooks?: string;
  local?: boolean;
  lang?: string;
  'allow-hooks-path'?: boolean;
}

export function parseProfile(v: string): Profile {
  const p = v.trim().toLowerCase();
  if (p === 'trabajo') return 'work';
  if (p === 'github' || p === 'actions') return 'ci';
  if ((PROFILES as readonly string[]).includes(p)) return p as Profile;
  throw new Error(t(`--profile tiene que ser personal, work o ci (llegó "${v}").`, `--profile must be personal, work or ci (got "${v}").`));
}

function parseLang(v: string): Lang {
  const l = v.trim().toLowerCase();
  if (l.startsWith('es')) return 'es';
  if (l.startsWith('en')) return 'en';
  throw new Error(t(`--lang tiene que ser es o en (llegó "${v}").`, `--lang must be es or en (got "${v}").`));
}

function parseMode(v: string): HookMode {
  const m = v.trim().toLowerCase();
  if (m === 'ai' || m === 'ia') return 'ai';
  if (m === 'rules' || m === 'reglas') return 'rules';
  throw new Error(t(`Modo de hook "${v}" no válido: ai o rules.`, `Hook mode "${v}" is not valid: ai or rules.`));
}

/** `pre-push:ai,pre-commit,claude-stop:rules,deploy` (also workflow, none). Hooks left out are off. */
export function parseHooks(spec: string, withAi: boolean): HookAnswers & { claudeLocal?: boolean } {
  const out: HookAnswers = { prePush: 'off', preCommit: 'off', claudeStop: 'off', agents: 'off', claudeLocal: false, workflow: false, deploy: false };
  const tokens = spec.split(',').map((s) => s.trim()).filter(Boolean);
  let none = false;
  for (const token of tokens) {
    const [rawName, rawMode] = token.split(':');
    const name = rawName.toLowerCase();
    const mode = rawMode === undefined ? undefined : parseMode(rawMode);
    if (['pre-push', 'prepush', 'push'].includes(name)) out.prePush = mode ?? (withAi ? 'ai' : 'rules');
    else if (['pre-commit', 'precommit', 'commit'].includes(name)) out.preCommit = mode ?? 'rules';
    else if (['claude-stop', 'claude', 'stop'].includes(name)) out.claudeStop = mode ?? 'rules';
    else if (['agents', 'agents-md', 'agents.md'].includes(name)) out.agents = mode ?? 'rules';
    else if (name === 'deploy') out.deploy = true;
    else if (['workflow', 'github', 'actions'].includes(name)) out.workflow = true;
    else if (['none', 'off', 'manual'].includes(name)) none = true;
    else throw new Error(t(`--hooks no entiende "${token}". Opciones: pre-push[:ai|:rules], pre-commit[:ai|:rules], claude-stop[:ai|:rules], agents[:ai|:rules], deploy, workflow, none.`, `--hooks doesn't understand "${token}". Options: pre-push[:ai|:rules], pre-commit[:ai|:rules], claude-stop[:ai|:rules], agents[:ai|:rules], deploy, workflow, none.`));
  }
  if (none && tokens.length > 1) throw new Error(t('--hooks: "none" va solo.', '--hooks: "none" goes alone.'));
  if (!withAi) {
    if (out.prePush === 'ai') out.prePush = 'rules';
    if (out.preCommit === 'ai') out.preCommit = 'rules';
    if (out.claudeStop === 'ai') out.claudeStop = 'rules';
    if (out.agents === 'ai') out.agents = 'rules';
  }
  return out;
}

/** Throws when the AI choice can't work as written. */
export function validateAi(ai: AiChoice): void {
  const p = ai.provider;
  if (ai.apiKeyEnv && !ENV_NAME.test(ai.apiKeyEnv)) {
    throw new Error(t('La variable de la clave tiene que ser un nombre (ej. MI_CLAVE), nunca la clave misma.', 'The key variable must be a name (e.g. MY_KEY), never the key itself.'));
  }
  if (ai.baseUrl && !/^https?:\/\/\S+$/i.test(ai.baseUrl)) throw new Error(t(`La URL "${ai.baseUrl}" no es válida (tiene que empezar con http:// o https://).`, `The URL "${ai.baseUrl}" is not valid (it must start with http:// or https://).`));
  if (p === 'cli' && !ai.command) throw new Error(t('Con --ai cli tenés que poner --command, por ejemplo --command "codex exec".', 'With --ai cli you need --command, for example --command "codex exec".'));
  if (NEEDS_MODEL.includes(p) && !ai.model) throw new Error(t(`Con --ai ${p} tenés que elegir el modelo con --model.`, `With --ai ${p} you need to choose the model with --model.`));
  if (p === 'openai-compatible' && !ai.baseUrl) throw new Error(t('Con --ai openai-compatible tenés que poner --base-url (ej. https://api.deepseek.com/v1).', 'With --ai openai-compatible you need --base-url (e.g. https://api.deepseek.com/v1).'));
}

function aiFromFlags(f: SetupFlags, det: Detected): AiChoice {
  const provider = f.ai!.trim().toLowerCase() as ProviderName;
  if (!(PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(t(`--ai "${f.ai}" no existe. Opciones: ${PROVIDERS.join(', ')}.`, `--ai "${f.ai}" doesn't exist. Options: ${PROVIDERS.join(', ')}.`));
  }
  if (provider === 'none') return { provider };
  const cur = currentAi(det.config);
  const base: AiChoice = cur?.provider === provider ? cur : { provider };
  return {
    provider,
    model: f.model ?? base.model ?? defaultModel(provider, det),
    apiKeyEnv: f['api-key-env'] ?? base.apiKeyEnv,
    baseUrl: f['base-url'] ?? base.baseUrl,
    command: f.command ?? base.command,
  };
}

/** --yes / --print: every answer from the flags, the rest from what is set up now or the profile. */
export function answersFromFlags(f: SetupFlags, det: Detected): Answers {
  const profile = f.profile ? parseProfile(f.profile) : currentProfile(det) ?? 'personal';
  let ai: AiChoice | undefined;
  if (f.ai) ai = aiFromFlags(f, det);
  else if (profile !== 'ci' || f.model) {
    ai = defaultAi(det);
    if (f.model && ai.provider !== 'none') ai = { ...ai, model: f.model };
  }
  if (ai) validateAi(ai);
  const withAi = Boolean(ai && ai.provider !== 'none');
  const hooks = f.hooks ? parseHooks(f.hooks, withAi) : defaultHooks(profile, ai, det);
  return {
    profile,
    ai,
    ...hooks,
    // work: always out of git; otherwise --local, or wherever the hook already is.
    claudeLocal: profile === 'work' || Boolean(f.local) || Boolean(installedHooks(det)?.claudeLocal),
    lang: f.lang ? parseLang(f.lang) : defaultLang(det),
    allowHooksPath: Boolean(f['allow-hooks-path']),
  };
}

// ---------------------------------------------------------------------------
// The plan: pure, from the answers and what detect() saw

export interface Action {
  kind: 'pre-push' | 'pre-commit' | 'claude-stop' | 'agents' | 'exclude' | 'workflow';
  op: 'install' | 'uninstall' | 'add';
  /** Absolute path of the file that changes. */
  path: string;
  ai?: boolean;
  local?: boolean;
}

export interface Plan {
  answers: Answers;
  root?: string;
  configPath: string;
  configText: string;
  configChanged: boolean;
  checkRegistry: boolean;
  learnings: 'repo' | 'local';
  /** false: the Claude Code hook never reads the conversation (work profile). */
  requestCheck?: boolean;
  actions: Action[];
  /** What the person should know: hooks left alone and why, a missing key variable... */
  notes: string[];
}

/** What the profile decides on its own (not asked; shown in the summary). */
function profileSettings(a: Answers, det: Detected): { checkRegistry: boolean; learnings: 'repo' | 'local'; requestCheck?: boolean } {
  const wasWork = currentProfile(det) === 'work';
  const cr = det.config.check_registry;
  const ln = det.config.learnings;
  const rc = det.config.request_check;
  // At work the conversation with the agent is never read (no request check) unless turned on by hand.
  if (a.profile === 'work') return { checkRegistry: false, learnings: 'local', requestCheck: false };
  return {
    checkRegistry: wasWork || typeof cr !== 'boolean' ? true : cr,
    learnings: wasWork || (ln !== 'repo' && ln !== 'local') ? 'repo' : ln,
    requestCheck: wasWork || typeof rc !== 'boolean' ? undefined : rc,
  };
}

function providerComment(p: ProviderName): string {
  switch (p) {
    case 'claude-cli':
      return t('tu Claude Code, con la cuenta en la que estés logueado', 'your Claude Code, with whatever account it is logged into');
    case 'ollama':
      return t('modelo local, en esta máquina', 'local model, on this machine');
    case 'cli':
      return t('un comando que lee el prompt por stdin', 'a command that reads the prompt on stdin');
    case 'none':
      return t('solo reglas, sin IA', 'rules only, no AI');
    default:
      return t('la clave queda en la variable de entorno, nunca en este archivo', 'the key stays in the environment variable, never in this file');
  }
}

export function configEdits(a: Answers, det: Detected): ConfigEdit[] {
  const s = profileSettings(a, det);
  const edits: ConfigEdit[] = [
    { path: ['profile'], value: a.profile, comment: t('personal | work | ci (lo eligió tollbar setup)', 'personal | work | ci (chosen with tollbar setup)') },
  ];
  if (a.ai) {
    const cur = currentAi(det.config);
    const raw = (det.config.ai && typeof det.config.ai === 'object' ? det.config.ai : {}) as Record<string, unknown>;
    const d = PROVIDER_DEFAULTS[a.ai.provider] ?? {};
    // A value equal to the provider's default is left out, unless the file already spells it out.
    const keep = (key: string, v: string | undefined, def: string | undefined) => (v === undefined ? undefined : v !== def || raw[key] === v ? v : undefined);
    const none = a.ai.provider === 'none';
    edits.push(
      { path: ['ai', 'provider'], value: a.ai.provider, comment: providerComment(a.ai.provider) },
      { path: ['ai', 'model'], value: none ? undefined : a.ai.model },
      { path: ['ai', 'command'], value: a.ai.provider === 'cli' ? a.ai.command : undefined },
      { path: ['ai', 'api_key_env'], value: none ? undefined : keep('api_key_env', a.ai.apiKeyEnv, d.apiKeyEnv) },
      { path: ['ai', 'base_url'], value: none ? undefined : keep('base_url', a.ai.baseUrl, d.baseUrl) },
    );
    // Another provider: what was tuned for the old one doesn't carry over.
    if (cur?.provider !== a.ai.provider) edits.push({ path: ['ai', 'effort'], value: undefined }, { path: ['ai', 'price'], value: undefined });
  }
  edits.push(
    {
      path: ['check_registry'],
      value: s.checkRegistry,
      comment: s.checkRegistry
        ? t('busca en npm los paquetes importados, para detectar nombres inventados', 'look up imported packages on npm to catch invented names')
        : t('no consulta npm: los nombres de paquetes internos no salen de la máquina', "don't query npm: internal package names never leave the machine"),
    },
    {
      path: ['learnings'],
      value: s.learnings,
      comment:
        s.learnings === 'local'
          ? t('las falsas alarmas se anotan dentro de .git de cada clon, fuera del repo', "false alarms are recorded inside each clone's .git, out of the repo")
          : t('las falsas alarmas se anotan en .tollbar/learnings.md del repo', "false alarms are recorded in the repo's .tollbar/learnings.md"),
    },
    {
      path: ['request_check'],
      value: s.requestCheck,
      comment:
        s.requestCheck === false
          ? t('el hook de Claude Code no lee la conversación para comparar lo pedido con lo hecho', "the Claude Code hook doesn't read the conversation to compare what was asked with what changed")
          : t('el hook de Claude Code compara lo pedido con lo hecho con cualquier IA', 'the Claude Code hook compares what was asked with what changed, with any AI'),
    },
    { path: ['hooks', 'pre_push'], value: a.prePush },
    { path: ['hooks', 'pre_commit'], value: a.preCommit },
    { path: ['hooks', 'claude_stop'], value: a.claudeStop },
    { path: ['hooks', 'agents'], value: a.agents },
  );
  return edits;
}

function configHeader(): string {
  return t(
    'tollbar: tu configuración personal, para todos los repos de esta PC.\nLa escribe "tollbar setup" (volvé a correrlo para cambiar algo); también la podés editar a mano.',
    'tollbar: your personal settings, for every repo on this machine.\nWritten by "tollbar setup" (run it again to change something); you can also edit it by hand.',
  );
}

function configFooter(): string {
  return t(
    'Más opciones:\ngate: major            # tollbar review sale con código 2 si hay algo major o peor\nbudget_usd_month: 5    # tope mensual en US$; al llegar, revisa solo con reglas',
    'More options:\ngate: major            # tollbar review exits 2 if something major or worse shows up\nbudget_usd_month: 5    # monthly cap in US$; once reached, reviews run with rules only',
  );
}

export function configText(a: Answers, det: Detected): string {
  return editYaml(det.configText, configEdits(a, det), {
    header: configHeader(),
    footer: configFooter(),
    sections: {
      hooks: t(
        'Lo que tollbar setup propone en cada repo: ai | rules | off (los hooks se instalan repo por repo)',
        'What tollbar setup suggests in each repo: ai | rules | off (hooks are installed repo by repo)',
      ),
    },
  });
}

function keyVar(ai: AiChoice): string | undefined {
  return ai.apiKeyEnv ?? PROVIDER_DEFAULTS[ai.provider]?.apiKeyEnv;
}

export function plan(a: Answers, det: Detected): Plan {
  const text = configText(a, det);
  const s = profileSettings(a, det);
  const actions: Action[] = [];
  const notes: string[] = [];
  const root = det.root;
  const wantsRepoHooks = a.prePush !== 'off' || a.preCommit !== 'off' || a.claudeStop !== 'off' || a.agents !== 'off' || a.workflow;

  if (a.ai) {
    const v = keyVar(a.ai);
    if (a.ai.provider === 'claude-cli' && !det.claude) {
      notes.push(t('No encuentro el comando claude: hasta que instales Claude Code (y te loguees), tollbar revisa solo con reglas.', "Can't find the claude command: until you install Claude Code (and log in), tollbar reviews with rules only."));
    } else if (v && a.ai.provider !== 'ollama' && !process.env[v]) {
      notes.push(t(`${v} no está definida en esta terminal. Definila antes de revisar: la clave va en esa variable, nunca en un archivo.`, `${v} is not set in this terminal. Set it before reviewing: the key goes in that variable, never in a file.`));
    } else if (a.ai.provider === 'ollama' && !det.ollama) {
      notes.push(t('Ollama no responde en localhost:11434. Prendelo con "ollama serve" antes de revisar.', 'Ollama is not answering on localhost:11434. Start it with "ollama serve" before reviewing.'));
    } else if (a.ai.provider === 'ollama' && a.ai.model && det.ollama && !det.ollama.some((m) => m === a.ai!.model || m === `${a.ai!.model}:latest`)) {
      notes.push(t(`Ollama no tiene el modelo ${a.ai.model}: ollama pull ${a.ai.model}`, `Ollama doesn't have the model ${a.ai.model}: ollama pull ${a.ai.model}`));
    }
  }

  if (!root) {
    if (wantsRepoHooks) {
      notes.push(
        t(
          'No estás dentro de un repo git, así que no instalé hooks (quedan guardados como preferencia). Entrá a cada repo y corré tollbar setup --yes.',
          "You're not inside a git repo, so no hooks were installed (they're saved as your preference). Go into each repo and run tollbar setup --yes.",
        ),
      );
    }
  } else {
    const h = det.hooks!;
    for (const [name, want, g] of [['pre-push', a.prePush, h.prePush], ['pre-commit', a.preCommit, h.preCommit]] as const) {
      if (want === 'off') {
        if (g.state === 'tollbar') actions.push({ kind: name, op: 'uninstall', path: g.path });
        if (g.manual) notes.push(t(`${g.via ?? g.path} llama a tollbar en una línea que agregaste a mano: si no la querés, sacala vos.`, `${g.via ?? g.path} calls tollbar from a line you added by hand: remove it yourself if you don't want it.`));
      } else if (g.state === 'foreign') {
        notes.push(
          g.manual
            ? t(`${g.via ?? g.path} ya llama a tollbar en el ${name} (agregado a mano): no lo toco.`, `${g.via ?? g.path} already calls tollbar on ${name} (added by hand): leaving it alone.`)
            : foreignHookHelp(root, name, g.path, want === 'ai'),
        );
      } else if (h.hooksPath && g.state !== 'tollbar' && !a.allowHooksPath) {
        notes.push(
          t(
            `Este repo usa core.hooksPath (${h.hooksPath}): el hook ${name} iría en esa carpeta, que suele commitearse o compartirse. No lo instalé. Si igual lo querés ahí: --allow-hooks-path`,
            `This repo uses core.hooksPath (${h.hooksPath}): the ${name} hook would go in that folder, which is usually committed or shared. Not installed. If you want it there anyway: --allow-hooks-path`,
          ),
        );
      } else if (g.state !== 'tollbar' || g.ai !== (want === 'ai')) {
        actions.push({ kind: name, op: 'install', path: g.path, ai: want === 'ai' });
      }
    }

    const local = a.claudeLocal;
    for (const c of h.claude) {
      if (a.claudeStop === 'off' || c.local !== local) actions.push({ kind: 'claude-stop', op: 'uninstall', path: c.path, local: c.local });
    }
    if (a.claudeStop !== 'off') {
      const there = h.claude.find((c) => c.local === local);
      if (!there || there.ai !== (a.claudeStop === 'ai') || !there.session) actions.push({ kind: 'claude-stop', op: 'install', path: claudeSettingsPath(root, local), local, ai: a.claudeStop === 'ai' });
      if (local && !det.localIgnored && det.excludePath) actions.push({ kind: 'exclude', op: 'add', path: det.excludePath });
    }

    if (a.claudeStop === 'off' && det.plugin?.enabled) {
      const mode = det.plugin.ai ? t('con IA', 'with AI') : t('solo reglas', 'rules only');
      notes.push(
        t(
          `Claude Code: ya lo cubre el plugin de tollbar (todos los repos, ${mode}). Para un hook propio en este repo: tollbar hook install [--ai].`,
          `Claude Code: already covered by the tollbar plugin (every repo, ${mode}). For a hook of its own in this repo: tollbar hook install [--ai].`,
        ),
      );
    }

    const ag = h.agents;
    if (ag) {
      // Work machine: nothing is added to the repo, so a new AGENTS.md stays out of git and a tracked one isn't changed.
      const agLocal = a.profile === 'work' || local;
      const want = a.agents === 'ai';
      if (a.agents === 'off') {
        if (ag.state === 'tollbar') actions.push({ kind: 'agents', op: 'uninstall', path: ag.path });
      } else if (agLocal && ag.tracked) {
        if (ag.state !== 'tollbar' || ag.ai !== want) {
          notes.push(
            t(
              `git sigue ${show(root, ag.path)}: en modo local no lo cambio. Si lo querés igual: tollbar hook install --agents (sin --local), o pegá el bloque a mano (tollbar hook install --agents --print).`,
              `git tracks ${show(root, ag.path)}: in local mode I don't change it. If you want it anyway: tollbar hook install --agents (without --local), or paste the block yourself (tollbar hook install --agents --print).`,
            ),
          );
        }
      } else if (ag.state !== 'tollbar' || ag.ai !== want) {
        actions.push({ kind: 'agents', op: 'install', path: ag.path, ai: want, local: agLocal });
      }
    }

    if (a.workflow) {
      if (det.workflow === 'foreign') notes.push(t(`Ya hay un ${workflowPath(root)} que no es de tollbar: no lo toco. Mirá examples/github-workflow.yml y sumalo a mano.`, `There's already a ${workflowPath(root)} that isn't tollbar's: leaving it alone. See examples/github-workflow.yml and add it by hand.`));
      else if (!det.workflow) actions.push({ kind: 'workflow', op: 'add', path: workflowPath(root) });
    }
  }

  if (a.profile === 'ci') {
    notes.push(
      t(
        'En GitHub la IA sale del secreto que cargues en Settings → Secrets and variables → Actions: ANTHROPIC_API_KEY, o CLAUDE_CODE_OAUTH_TOKEN (tu suscripción, con install-claude: true). Sin secreto, revisa solo con reglas.',
        'On GitHub the AI comes from the secret you add in Settings → Secrets and variables → Actions: ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN (your subscription, with install-claude: true). With no secret, it reviews with rules only.',
      ),
    );
  }

  return {
    answers: a,
    root,
    configPath: det.configPath,
    configText: text,
    configChanged: text !== (det.configText ?? ''),
    checkRegistry: s.checkRegistry,
    learnings: s.learnings,
    requestCheck: s.requestCheck,
    actions,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Showing the plan

export function profileLabel(p: string | undefined): string {
  if (p === 'work') return t('trabajo', 'work');
  if (p === 'personal') return 'personal';
  if (p === 'ci') return t('solo GitHub', 'GitHub only');
  return t('sin elegir', 'not chosen');
}

export function modeLabel(ai: boolean): string {
  return ai ? t('con IA', 'with AI') : t('solo reglas', 'rules only');
}

export function aiLabel(ai: AiChoice | undefined): string {
  if (!ai) return t('la de tu configuración (sin cambios)', 'the one in your settings (unchanged)');
  if (ai.provider === 'none') return t('ninguna: solo reglas', 'none: rules only');
  if (ai.provider === 'cli') return `cli (${ai.command})`;
  return `${ai.provider}${ai.model ? ` (${ai.model})` : ''}`;
}

function show(root: string | undefined, p: string): string {
  if (!root) return p;
  const rel = relative(resolve(root), p);
  return rel && !rel.startsWith('..') ? rel : p;
}

export function renderPlan(pl: Plan): string {
  const a = pl.answers;
  const rows: Array<[string, string, string]> = [];
  rows.push([
    pl.configChanged ? t('escribir', 'write') : t('igual', 'same'),
    pl.configPath,
    `(${t('perfil', 'profile')}: ${profileLabel(a.profile)}${pl.configChanged ? '' : t(', sin cambios', ', unchanged')})`,
  ]);
  const details = [
    `${t('IA', 'AI')}: ${aiLabel(a.ai)}`,
    pl.checkRegistry ? t('consulta npm por paquetes inventados', 'checks npm for invented packages') : t('no consulta npm', "doesn't query npm"),
    pl.learnings === 'local' ? t('falsas alarmas fuera del repo', 'false alarms kept out of the repo') : t('falsas alarmas en .tollbar/learnings.md', 'false alarms in .tollbar/learnings.md'),
    ...(pl.requestCheck === false ? [t('no lee la conversación con el agente', "doesn't read the conversation with the agent")] : []),
  ];
  rows.push(['', details.join(' · '), '']);
  for (const x of pl.actions) {
    const where = show(pl.root, x.path);
    if (x.kind === 'pre-push' || x.kind === 'pre-commit') {
      const shared = pl.root && !relative(resolve(pl.root), x.path).split(/[\\/]/).includes('.git');
      rows.push(
        x.op === 'install'
          ? [t('instalar', 'install'), where, `(${shared ? t('carpeta de core.hooksPath', 'core.hooksPath folder') : t('este clon, no se commitea', 'this clone, never committed')}) · ${modeLabel(Boolean(x.ai))}`]
          : [t('sacar', 'remove'), where, t(`(el hook ${x.kind} de tollbar)`, `(tollbar's ${x.kind} hook)`)],
      );
    } else if (x.kind === 'claude-stop') {
      const note = x.local
        ? t('ignorado por git', 'ignored by git')
        : t('va con el repo si lo commiteás; --local lo deja fuera de git', 'goes with the repo if you commit it; --local keeps it out of git');
      rows.push(
        x.op === 'install'
          ? [t('instalar', 'install'), where, `(${note}) · ${t('Claude Code', 'Claude Code')}, ${modeLabel(Boolean(x.ai))}`]
          : [t('sacar', 'remove'), where, t('(solo el hook de tollbar; lo demás queda)', "(only tollbar's hook; everything else stays)")],
      );
    } else if (x.kind === 'agents') {
      const note = x.local ? t('ignorado por git', 'ignored by git') : t('va con el repo si lo commiteás', 'goes with the repo if you commit it');
      rows.push(
        x.op === 'install'
          ? [t('agregar', 'add'), where, `(${t('bloque para Codex, Cursor y otros agentes', 'block for Codex, Cursor and other agents')}; ${note}) · ${modeLabel(Boolean(x.ai))}`]
          : [t('sacar', 'remove'), where, t('(solo el bloque de tollbar; lo demás queda)', "(only tollbar's block; everything else stays)")],
      );
    } else if (x.kind === 'exclude') {
      rows.push([t('agregar', 'add'), `${LOCAL_SETTINGS} → ${where}`, t('(para que git lo ignore, sin tocar .gitignore)', '(so git ignores it, without touching .gitignore)')]);
    } else if (x.kind === 'workflow') {
      rows.push([t('agregar', 'add'), where, t('(GitHub Actions: commitealo y hacé push)', '(GitHub Actions: commit and push it)')]);
    }
  }
  const w0 = Math.max(...rows.map((r) => r[0].length));
  // Align the notes of the repo files; the config's absolute path is usually too long to set the width.
  const w1 = Math.min(50, Math.max(0, ...rows.slice(2).filter((r) => r[2]).map((r) => r[1].length)));
  const out = [t('Voy a hacer esto:', "Here's what I'll do:")];
  for (const [verb, what, note] of rows) out.push(`  ${verb.padEnd(w0)}  ${note ? what.padEnd(w1) : what}${note ? `  ${note}` : ''}`.trimEnd());
  if (!pl.actions.length && !pl.notes.length && pl.root && a.profile !== 'ci') out.push(`  ${''.padEnd(w0)}  ${t('hooks de este repo: ya están como pediste', "this repo's hooks: already as you asked")}`);
  if (a.deploy) out.push('', ...deployLines());
  if (pl.notes.length) out.push('', ...pl.notes.map((n) => `${t('Ojo', 'Note')}: ${n}`));
  return out.join('\n');
}

export function deployLines(): string[] {
  return [
    t('Para tu script de deploy (no instalo nada; pegalo vos):', "For your deploy script (nothing gets installed; paste it yourself):"),
    `  tollbar review --since-deploy --gate major || exit 1`,
    t('  ... tu deploy ...', '  ... your deploy ...'),
    `  tollbar mark-deploy`,
  ];
}

// ---------------------------------------------------------------------------
// Doing it

const WORKFLOW_TEMPLATE = fileURLToPath(new URL('../examples/github-workflow.yml', import.meta.url));

export function apply(pl: Plan): { lines: string[]; failed: boolean } {
  const lines: string[] = [];
  let failed = false;
  if (pl.configChanged) {
    mkdirSync(dirname(pl.configPath), { recursive: true });
    writeFileSync(pl.configPath, pl.configText, 'utf8');
    lines.push(t(`Escrito ${pl.configPath}`, `Wrote ${pl.configPath}`));
  }
  for (const x of pl.actions) {
    const where = show(pl.root, x.path);
    try {
      if ((x.kind === 'pre-push' || x.kind === 'pre-commit') && x.op === 'install') installGitHook(pl.root!, { ai: Boolean(x.ai), hook: x.kind });
      else if (x.kind === 'pre-push' || x.kind === 'pre-commit') uninstallGitHook(pl.root!, x.kind);
      else if (x.kind === 'claude-stop' && x.op === 'install') installHook(pl.root!, { ai: Boolean(x.ai), local: Boolean(x.local) });
      else if (x.kind === 'claude-stop') uninstallHook(pl.root!, { local: Boolean(x.local) });
      else if (x.kind === 'agents' && x.op === 'install') installAgents(pl.root!, { ai: Boolean(x.ai), local: Boolean(x.local) });
      else if (x.kind === 'agents') uninstallAgents(pl.root!);
      else if (x.kind === 'exclude') {
        const cur = existsSync(x.path) ? readFileSync(x.path, 'utf8') : '';
        mkdirSync(dirname(x.path), { recursive: true });
        appendFileSync(x.path, `${cur && !cur.endsWith('\n') ? '\n' : ''}${LOCAL_SETTINGS}\n`, 'utf8');
      } else if (x.kind === 'workflow') {
        mkdirSync(dirname(x.path), { recursive: true });
        // The example starts with "Copy this file to .github/workflows/..."; here it is already copied.
        writeFileSync(x.path, readFileSync(WORKFLOW_TEMPLATE, 'utf8').replace(/^# Copy this file[^\n]*\n/, ''), 'utf8');
      }
      const verb = x.op === 'uninstall' ? t('Sacado', 'Removed') : x.op === 'add' ? t('Agregado', 'Added') : t('Instalado', 'Installed');
      if (x.kind === 'agents') lines.push(x.op === 'install' ? t(`Agregado el bloque de tollbar en ${where}`, `Added tollbar's block to ${where}`) : t(`Sacado el bloque de tollbar de ${where}`, `Removed tollbar's block from ${where}`));
      else lines.push(`${verb} ${where}${x.kind === 'exclude' ? ` (${LOCAL_SETTINGS})` : ''}`);
    } catch (err) {
      failed = true;
      lines.push(t(`No pude con ${where}: ${(err as Error).message}`, `Couldn't do ${where}: ${(err as Error).message}`));
    }
  }
  return { lines, failed };
}

/** Builds what the drivers need from a choice that isn't written yet. */
export function aiConfigOf(c: AiChoice): AiConfig {
  const d = PROVIDER_DEFAULTS[c.provider] ?? {};
  return {
    provider: c.provider,
    model: c.model ?? d.model,
    command: c.command,
    apiKeyEnv: c.apiKeyEnv ?? d.apiKeyEnv,
    baseUrl: c.baseUrl ?? d.baseUrl,
    fallbacks: true,
    verify: false,
    concurrency: 1,
    timeoutSeconds: 120,
  };
}

/** One tiny call to the AI (it spends a few tokens): does it answer, and how fast. */
export async function testAi(cfg: AiConfig): Promise<{ ok: boolean; ms: number; error?: string }> {
  const started = Date.now();
  try {
    const driver = makeDriver({ ...cfg, timeoutSeconds: Math.min(cfg.timeoutSeconds, 120) });
    if (!driver) return { ok: true, ms: 0 };
    const r = await driver.complete({
      system: 'This is a connectivity check. Answer only with the JSON object requested.',
      prompt: 'Reply with {"ok": true}.',
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
    });
    const ok = (r.data as any)?.ok === true;
    return { ok, ms: Date.now() - started, error: ok ? undefined : t('respondió algo inesperado', 'answered something unexpected') };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: (err as Error).message };
  }
}

export function seconds(ms: number): string {
  const s = (ms / 1000).toFixed(1);
  return lang() === 'es' ? s.replace('.', ',') : s;
}

export function testLine(r: { ok: boolean; ms: number; error?: string }, provider: string): string {
  if (r.ok) return t(`ok (${seconds(r.ms)} s)`, `ok (${seconds(r.ms)} s)`);
  const hint = provider === 'claude-cli' ? t(' ¿Claude Code está logueado? Probá: claude -p "respondé ok"', ' Is Claude Code logged in? Try: claude -p "reply ok"') : '';
  return t(`falló: ${r.error}.${hint}`, `failed: ${r.error}.${hint}`);
}

// ---------------------------------------------------------------------------
// Questions, one per line

export class Cancelled extends Error {}

export interface Prompter {
  /** Shows the question (no newline) and returns the line typed, trimmed. */
  ask(question: string): Promise<string>;
  say(line: string): void;
  close(): void;
}

/**
 * Line-based questions on the terminal. `terminal: false` keeps the console in its normal line mode
 * (no raw mode: the console itself echoes and edits the line, the same in PowerShell 5.1, cmd, Git Bash
 * and Unix terminals). Lines are queued, so answers piped in all at once aren't lost.
 */
export function terminalPrompter(): Prompter {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  const queue: string[] = [];
  let waiting: ((line: string | null) => void) | null = null;
  let closed = false;
  rl.on('line', (line) => {
    if (waiting) {
      const w = waiting;
      waiting = null;
      w(line);
    } else queue.push(line);
  });
  rl.on('close', () => {
    closed = true;
    if (waiting) {
      const w = waiting;
      waiting = null;
      w(null);
    }
  });
  rl.on('SIGINT', () => rl.close());
  return {
    async ask(question) {
      rl.setPrompt(question);
      rl.prompt();
      const line = queue.length ? queue.shift()! : closed ? null : await new Promise<string | null>((r) => (waiting = r));
      if (line === null) throw new Cancelled();
      return line.trim();
    },
    say(line) {
      process.stdout.write(line + '\n');
    },
    close() {
      rl.close();
    },
  };
}

async function choose(p: Prompter, options: string[], def: number): Promise<number> {
  for (const [i, o] of options.entries()) p.say(`   ${i + 1}. ${o}`);
  for (;;) {
    const a = await p.ask(`   [${def}] > `);
    if (!a) return def;
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return n;
    p.say(t(`   Elegí un número del 1 al ${options.length}.`, `   Pick a number from 1 to ${options.length}.`));
  }
}

async function askText(p: Prompter, label: string, def: string | undefined, check?: (v: string) => string | undefined): Promise<string> {
  for (;;) {
    const a = (await p.ask(`   ${label}${def ? ` [${def}]` : ''} > `)) || def || '';
    const problem = !a ? t('Hace falta un valor.', 'A value is needed.') : check?.(a);
    if (!problem) return a;
    p.say(`   ${problem}`);
  }
}

async function yesNo(p: Prompter, question: string, def: boolean): Promise<boolean> {
  for (;;) {
    const a = (await p.ask(`${question} ${def ? t('[S/n]', '[Y/n]') : t('[s/N]', '[y/N]')} > `)).toLowerCase();
    if (!a) return def;
    if (['s', 'si', 'sí', 'y', 'yes'].includes(a)) return true;
    if (['n', 'no'].includes(a)) return false;
    p.say(t('   Contestá s o n.', '   Answer y or n.'));
  }
}

function found(det: Detected): string {
  const parts = [det.claude ? `Claude Code ${det.claude}` : t('Claude Code no está', 'no Claude Code')];
  const keys = KEY_VARS.filter((k) => det.keys[k]);
  parts.push(keys.length ? keys.map((k) => t(`${k} definida`, `${k} set`)).join(' · ') : t('ninguna API key definida', 'no API key set'));
  parts.push(det.ollama ? t(`Ollama prendido (${det.ollama.length} modelos)`, `Ollama running (${det.ollama.length} models)`) : t('Ollama apagado', 'Ollama off'));
  return parts.join(' · ');
}

const notKey = (v: string) => (ENV_NAME.test(v) ? undefined : t('Poné el nombre de la variable (ej. MI_CLAVE), nunca la clave.', 'Type the variable name (e.g. MY_KEY), never the key.'));
const notUrl = (v: string) => (/^https?:\/\/\S+$/i.test(v) ? undefined : t('Tiene que empezar con http:// o https://', 'It must start with http:// or https://'));

async function askAi(p: Prompter, det: Detected, def: AiChoice): Promise<AiChoice> {
  p.say(`   ${t('Encontré', 'Found')}: ${found(det)}`);
  const kind = (pv: ProviderName) => (pv === 'claude-cli' ? 1 : API_PROVIDERS.includes(pv) ? 2 : pv === 'ollama' ? 3 : pv === 'none' ? 4 : 5);
  const n = await choose(
    p,
    [
      `${t('Claude Code, con la cuenta en la que estés logueado', 'Claude Code, with whatever account you are logged into')}${det.claude ? t('   (recomendado)', '   (recommended)') : t('   (no lo encuentro)', "   (can't find it)")}`,
      t('Una API key (Anthropic, OpenAI, OpenRouter, Gemini, otra)', 'An API key (Anthropic, OpenAI, OpenRouter, Gemini, other)'),
      t('Un modelo local (Ollama)', 'A local model (Ollama)'),
      t('Sin IA: solo reglas', 'No AI: rules only'),
      t('Otro programa de IA por comando (codex exec, gemini -p...)', 'Another AI program, as a command (codex exec, gemini -p...)'),
    ],
    kind(def.provider),
  );
  const same = (pv: ProviderName) => (def.provider === pv ? def : undefined);
  if (n === 1) return { provider: 'claude-cli', model: same('claude-cli')?.model ?? 'sonnet' };
  if (n === 4) return { provider: 'none' };
  if (n === 5) return { provider: 'cli', command: await askText(p, t('Comando', 'Command'), same('cli')?.command) };
  if (n === 3) {
    const cur = same('ollama')?.model;
    let model: string;
    if (det.ollama?.length) {
      const list = det.ollama.slice(0, 9);
      p.say(`   ${t('Modelo', 'Model')}:`);
      const i = await choose(p, list, Math.max(1, list.indexOf(cur ?? '') + 1));
      model = list[i - 1];
    } else {
      p.say(t('   Ollama no responde ahora en localhost:11434; igual lo dejo configurado.', "   Ollama isn't answering on localhost:11434 right now; I'll set it up anyway."));
      model = await askText(p, t('Modelo (ej. qwen2.5-coder)', 'Model (e.g. qwen2.5-coder)'), cur);
    }
    return { provider: 'ollama', model };
  }
  p.say(`   ${t('¿Cuál?', 'Which one?')}`);
  const labels: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter', gemini: 'Gemini', 'openai-compatible': t('Otra compatible con OpenAI (DeepSeek, Groq...)', 'Another OpenAI-compatible API (DeepSeek, Groq...)') };
  const opts = API_PROVIDERS.map((pv) => {
    const v = PROVIDER_DEFAULTS[pv]?.apiKeyEnv;
    return v ? `${labels[pv]} (${v}: ${det.keys[v] ? t('definida', 'set') : t('no definida', 'not set')})` : labels[pv];
  });
  const firstWithKey = API_PROVIDERS.findIndex((pv) => det.keys[PROVIDER_DEFAULTS[pv]?.apiKeyEnv ?? '']);
  const k = await choose(p, opts, API_PROVIDERS.includes(def.provider) ? API_PROVIDERS.indexOf(def.provider) + 1 : firstWithKey + 1 || 1);
  const provider = API_PROVIDERS[k - 1];
  const cur = same(provider);
  const baseUrl = provider === 'openai-compatible' ? await askText(p, 'base_url', cur?.baseUrl, notUrl) : cur?.baseUrl;
  const apiKeyEnv = await askText(p, t('Variable de entorno con la clave (el nombre, nunca la clave)', 'Environment variable holding the key (the name, never the key)'), cur?.apiKeyEnv ?? PROVIDER_DEFAULTS[provider]?.apiKeyEnv, notKey);
  const model = await askText(p, t('Modelo', 'Model'), cur?.model ?? defaultModel(provider, det));
  return { provider, model, apiKeyEnv, baseUrl };
}

function parseHookAnswer(a: string, def: HookAnswers, withAi: boolean): HookAnswers | string {
  const out: HookAnswers = { ...def, prePush: 'off', preCommit: 'off', claudeStop: 'off', agents: 'off', deploy: false };
  const tokens = a.split(/[,\s]+/).filter(Boolean);
  for (const tok of tokens) {
    const [num, rawMode] = tok.split(':');
    let mode: HookMode | undefined;
    try {
      mode = rawMode === undefined ? undefined : parseMode(rawMode);
    } catch (err) {
      return (err as Error).message;
    }
    if (mode === 'ai' && !withAi) return t('Elegiste no usar IA: los hooks van con solo reglas.', 'You chose no AI: hooks run with rules only.');
    if (num === '1') out.prePush = mode ?? (def.prePush === 'off' ? (withAi ? 'ai' : 'rules') : def.prePush);
    else if (num === '2') out.claudeStop = mode ?? (def.claudeStop === 'off' ? 'rules' : def.claudeStop);
    else if (num === '3') out.preCommit = mode ?? (def.preCommit === 'off' ? 'rules' : def.preCommit);
    else if (num === '4') out.agents = mode ?? (def.agents === 'off' ? 'rules' : def.agents);
    else if (num === '5') out.deploy = true;
    else if (num === '6') {
      if (tokens.length > 1) return t('El 6 va solo.', '6 goes alone.');
    } else return t('Elegí números del 1 al 6, separados por coma.', 'Pick numbers from 1 to 6, separated by commas.');
  }
  return out;
}

/** The interactive questions. Defaults (Enter) are what is set up now, else what the profile suggests. */
export async function askAnswers(p: Prompter, det: Detected, f: SetupFlags, onTest?: (ai: AiChoice) => Promise<string>): Promise<Answers> {
  let q = 0;
  const title = (s: string) => {
    p.say('');
    p.say(`${++q}) ${s}`);
  };
  p.say(t('tollbar: 3 preguntas como mucho y queda andando. Enter acepta lo que está entre [corchetes].', 'tollbar: 3 questions at most and it is ready. Enter accepts what is in [brackets].'));
  p.say(t('Podés volver a correr esto cuando quieras para cambiar algo.', 'Run this again any time to change something.'));

  const profiles: Profile[] = ['personal', 'work', 'ci'];
  const defProfile = f.profile ? parseProfile(f.profile) : currentProfile(det) ?? 'personal';
  title(t('¿Dónde vas a usar tollbar?', 'Where will you use tollbar?'));
  const profile = profiles[
    (await choose(
      p,
      [
        t('En mi máquina, con mis proyectos', 'On my machine, with my own projects'),
        t('En la máquina del trabajo (nada se agrega al repo; el código solo va a la IA de la empresa)', "On my work machine (nothing is added to the repo; code only goes to the company's AI)"),
        t('Solo en GitHub (Actions)', 'Only on GitHub (Actions)'),
      ],
      profiles.indexOf(defProfile) + 1,
    )) - 1
  ];

  let ai: AiChoice | undefined;
  if (profile !== 'ci') {
    title(t('¿Con qué IA?', 'Which AI?'));
    const flagAi = f.ai ? aiFromFlags(f, det) : undefined;
    ai = await askAi(p, det, flagAi ?? defaultAi(det));
    if (ai.provider !== 'none' && onTest) {
      if (await yesNo(p, t('   ¿La pruebo ahora? Es una llamada corta que gasta unos pocos tokens de tu cuenta.', '   Test it now? One short call that spends a few tokens from your account.'), false)) {
        p.say(`   ${t('Probando la IA...', 'Testing the AI...')} ${await onTest(ai)}`);
      }
    }
  }

  const withAi = Boolean(ai && ai.provider !== 'none');
  let hooks = defaultHooks(profile, ai, det);
  let allowHooksPath = Boolean(f['allow-hooks-path']);
  if (profile === 'ci') {
    title(t('¿Agrego el workflow de GitHub Actions?', 'Add the GitHub Actions workflow?'));
    if (!det.root) p.say(t('   No estás en un repo git: corré esto adentro del repo para agregarlo.', "   You're not in a git repo: run this inside the repo to add it."));
    else if (det.workflow === 'tollbar') p.say(t(`   Ya está: ${show(det.root, workflowPath(det.root))}`, `   Already there: ${show(det.root, workflowPath(det.root))}`));
    else hooks = { ...hooks, workflow: await yesNo(p, t('   .github/workflows/tollbar.yml (se commitea con el repo).', '   .github/workflows/tollbar.yml (committed with the repo).'), true) };
  } else {
    title(t('¿Cuándo querés que revise? (varios, separados por coma)', 'When should it review? (several, separated by commas)'));
    const tag = (m: HookMode, fallback: HookMode) => `[${modeLabel((m === 'off' ? fallback : m) === 'ai')}]`;
    const lines = [
      `${t('Antes de cada git push de este repo', 'Before every git push from this repo').padEnd(44)} ${tag(hooks.prePush, withAi ? 'ai' : 'rules')}`,
      `${t('Cuando Claude Code termina una tarea', 'When Claude Code finishes a task').padEnd(44)} ${tag(hooks.claudeStop, 'rules')}`,
      `${t('En cada git commit (claves, .env...)', 'On every git commit (keys, .env...)').padEnd(44)} ${tag(hooks.preCommit, 'rules')}`,
      `${t('Al terminar Codex, Cursor y cía. (AGENTS.md)', 'When Codex, Cursor & co. finish (AGENTS.md)').padEnd(44)} ${tag(hooks.agents, 'rules')}`,
      t('Antes de deployar (te doy la línea para tu script)', 'Before deploying (I give you the line for your script)'),
      t('Solo cuando yo lo pida', 'Only when I ask'),
    ];
    for (const [i, l] of lines.entries()) p.say(`   ${i + 1}. ${l}`);
    if (withAi) p.say(t('   Para cambiar cómo revisa uno: 1:reglas o 2:ia', '   To change how one reviews: 1:rules or 2:ai'));
    if (!det.root) p.say(t('   (No estás en un repo git: lo que elijas queda como preferencia; los hooks se instalan desde cada repo.)', "   (You're not in a git repo: your choice is saved as a preference; hooks get installed from each repo.)"));
    const defNums = [hooks.prePush !== 'off' ? '1' : '', hooks.claudeStop !== 'off' ? '2' : '', hooks.preCommit !== 'off' ? '3' : '', hooks.agents !== 'off' ? '4' : ''].filter(Boolean).join(',') || '6';
    for (;;) {
      const a = await p.ask(`   [${defNums}] > `);
      const r = parseHookAnswer(a || defNums, hooks, withAi);
      if (typeof r !== 'string') {
        hooks = r;
        break;
      }
      p.say(`   ${r}`);
    }
    const h = det.hooks;
    const newGitHook = (hooks.prePush !== 'off' && h?.prePush.state === 'none') || (hooks.preCommit !== 'off' && h?.preCommit.state === 'none');
    if (newGitHook && h?.hooksPath && !allowHooksPath) {
      allowHooksPath = await yesNo(
        p,
        t(
          `   Ojo: este repo usa core.hooksPath (${h.hooksPath}). El hook iría en esa carpeta, que suele commitearse o compartirse. ¿Lo instalo igual?`,
          `   Careful: this repo uses core.hooksPath (${h.hooksPath}). The hook would go in that folder, which is usually committed or shared. Install it anyway?`,
        ),
        false,
      );
    }
  }

  const chosen: Lang = f.lang ? parseLang(f.lang) : defaultLang(det);

  return {
    profile,
    ai,
    ...hooks,
    claudeLocal: profile === 'work' || Boolean(f.local) || hooks.claudeLocal,
    lang: chosen,
    allowHooksPath,
  };
}

// ---------------------------------------------------------------------------
// The command

export function setupHelp(noTerminal = false): string {
  const gitBash = noTerminal && process.env.MSYSTEM;
  return [
    noTerminal
      ? t('tollbar setup pregunta cómo lo vas a usar, pero acá no hay una terminal para contestar. Pasale las respuestas como opciones:', "tollbar setup asks how you'll use it, but there's no terminal here to answer. Pass the answers as options:")
      : t('tollbar setup: deja tollbar andando en esta máquina y en este repo. Sin opciones, pregunta; con --yes, no pregunta nada.', 'tollbar setup: gets tollbar working on this machine and in this repo. With no options it asks; with --yes it asks nothing.'),
    '',
    t('  1) Dónde lo usás     --profile personal | work | ci', '  1) Where            --profile personal | work | ci'),
    t('                       work: nada se agrega al repo y no se consulta npm', '                       work: nothing is added to the repo and npm is not queried'),
    t('  2) Con qué IA        --ai claude-cli | anthropic | openai | openrouter | gemini | ollama | openai-compatible | cli | none', '  2) Which AI         --ai claude-cli | anthropic | openai | openrouter | gemini | ollama | openai-compatible | cli | none'),
    t('                       [--model <modelo>] [--api-key-env <NOMBRE_DE_LA_VARIABLE>] [--base-url <url>] [--command "<comando>"]', '                       [--model <model>] [--api-key-env <VARIABLE_NAME>] [--base-url <url>] [--command "<command>"]'),
    t('  3) Cuándo revisa     --hooks pre-push:ai,claude-stop:rules,pre-commit   (también: agents, deploy, workflow, none)', '  3) When             --hooks pre-push:ai,claude-stop:rules,pre-commit   (also: agents, deploy, workflow, none)'),
    t('                       --local: el hook de Claude Code en .claude/settings.local.json (con work, siempre)', '                       --local: the Claude Code hook in .claude/settings.local.json (always with work)'),
    '',
    t('  --yes, -y            no pregunta: lo que no pases queda como está ahora, o como lo sugiere el perfil', "  --yes, -y            asks nothing: what you don't pass stays as it is now, or as the profile suggests"),
    t('  --print              muestra lo que haría, sin escribir nada', '  --print              shows what it would do, without writing anything'),
    t('  --check              prueba la IA con una llamada corta (gasta unos pocos tokens)', '  --check              tests the AI with one short call (spends a few tokens)'),
    t('  --allow-hooks-path   instala los hooks de git aunque el repo use core.hooksPath', '  --allow-hooks-path   installs the git hooks even if the repo uses core.hooksPath'),
    t('  --ask                pregunta aunque la entrada no parezca una terminal (Git Bash con mintty)', "  --ask                asks even if the input doesn't look like a terminal (Git Bash with mintty)"),
    '',
    t('Ejemplo:', 'Example:'),
    '  tollbar setup --yes --profile work --ai claude-cli --hooks pre-push:ai,claude-stop:rules',
    '',
    t('Las claves de API nunca van en la configuración: quedan en variables de entorno.', 'API keys never go in the settings file: they stay in environment variables.'),
    ...(gitBash ? ['', t('¿Estás en Git Bash y esto sí es una terminal? Probá tollbar setup --ask, o usá PowerShell.', 'In Git Bash and this is a real terminal? Try tollbar setup --ask, or use PowerShell.')] : []),
  ].join('\n');
}

export interface SetupOptions {
  cwd: string;
  flags: SetupFlags & { yes?: boolean; print?: boolean; check?: boolean };
  /** There is someone to answer questions (stdin is a terminal, or --ask). */
  interactive: boolean;
  out: (line: string) => void;
  prompter?: () => Prompter;
  detect?: (cwd: string) => Promise<Detected>;
  test?: (cfg: AiConfig) => Promise<{ ok: boolean; ms: number; error?: string }>;
}

/** Runs tollbar setup and returns the exit code (2: no terminal and no --yes, so nothing was asked or written). */
export async function runSetup(o: SetupOptions): Promise<number> {
  const unattended = Boolean(o.flags.yes || o.flags.print);
  if (!unattended && !o.interactive) {
    o.out(setupHelp(true));
    return 2;
  }
  const det = await (o.detect ?? detect)(o.cwd);
  if (str(det.config.language)) setLang(det.config.language);
  const runTest = o.test ?? testAi;
  const prompter = unattended ? undefined : (o.prompter ?? terminalPrompter)();
  let failed = false;
  try {
    let answers: Answers;
    if (prompter) {
      answers = await askAnswers(prompter, det, o.flags, async (ai) => {
        const r = await runTest(aiConfigOf(ai));
        if (!r.ok) failed = true;
        return testLine(r, ai.provider);
      });
    } else answers = answersFromFlags(o.flags, det);
    setLang(answers.lang);

    const pl = plan(answers, det);
    o.out('');
    o.out(renderPlan(pl));
    if (unattended && o.flags.check && answers.ai && answers.ai.provider !== 'none') {
      const r = await runTest(aiConfigOf(answers.ai));
      if (!r.ok) failed = true;
      o.out('');
      o.out(`${t('Probando la IA...', 'Testing the AI...')} ${testLine(r, answers.ai.provider)}`);
    }
    if (o.flags.print) {
      o.out('');
      o.out(t('(--print: no escribí nada. Para hacerlo, el mismo comando con --yes y sin --print.)', '(--print: nothing was written. To do it, run the same command with --yes and without --print.)'));
      return failed ? 1 : 0;
    }
    if (!pl.configChanged && !pl.actions.length) {
      o.out('');
      o.out(t('No hay nada que cambiar: ya está todo así.', 'Nothing to change: everything is already like that.'));
      return failed ? 1 : 0;
    }
    if (prompter) {
      prompter.say('');
      if (!(await yesNo(prompter, t('¿Sigo?', 'Go ahead?'), true))) {
        o.out(t('Listo, no cambié nada.', 'OK, nothing was changed.'));
        return 0;
      }
    }
    const done = apply(pl);
    o.out('');
    for (const l of done.lines) o.out(l);
    if (done.failed) failed = true;
    o.out('');
    o.out(t('Listo. Probalo: tollbar review   ·   Ver cómo quedó: tollbar status   ·   Cambiar: tollbar setup', 'Done. Try it: tollbar review   ·   See the setup: tollbar status   ·   Change it: tollbar setup'));
    return failed ? 1 : 0;
  } catch (err) {
    if (err instanceof Cancelled) {
      o.out('');
      o.out(t('Cancelado: no cambié nada.', 'Cancelled: nothing was changed.'));
      return 130;
    }
    throw err;
  } finally {
    prompter?.close();
  }
}
