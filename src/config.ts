import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { SEVERITIES, type Severity } from './types.ts';
import { resolveLanguage, setLang, t } from './i18n.ts';
import { resolveCommand } from './which.ts';

export const PROVIDERS = [
  'claude-cli',
  'cli',
  'anthropic',
  'openai',
  'openrouter',
  'gemini',
  'ollama',
  'openai-compatible',
  'none',
] as const;

export type ProviderName = (typeof PROVIDERS)[number];

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface Price {
  /** US$ per million input tokens. */
  input: number;
  /** US$ per million output tokens. */
  output: number;
}

export interface AiConfig {
  provider: ProviderName;
  /** Model name passed to the provider (e.g. "sonnet" for claude-cli, "claude-opus-5-5" for anthropic). */
  model?: string;
  /** For provider "cli": the command that reads the prompt on stdin and prints the answer. */
  command?: string;
  /** Name of the environment variable that holds the API key. */
  apiKeyEnv?: string;
  /** For OpenAI-compatible providers. */
  baseUrl?: string;
  /** Anthropic: how much the model thinks (low…max). */
  effort?: Effort;
  /** Anthropic: retry on another model server-side if the first one declines (security code can trip safety filters). */
  fallbacks: boolean;
  /** Overrides the built-in price table, used for the cost estimate and the budget. */
  price?: Price;
  /** Run a second, skeptical pass that tries to refute each AI finding. */
  verify: boolean;
  timeoutSeconds: number;
}

export interface Config {
  ai: AiConfig;
  /** Monthly cap in US$ for this machine; when reached, reviews run with rules only. */
  budgetUsdMonth?: number;
  language: string;
  gate: Severity | 'none';
  minSeverity: Severity;
  maxFindings: number;
  ignore: string[];
  disabledRules: string[];
  rulesFiles: string[];
  learningsFile: string;
  /** Look up imported npm packages in the public registry to catch invented names. */
  checkRegistry: boolean;
  /** Where the config was loaded from, if anywhere. */
  source?: string;
  /** Settings from the repo's file that were not applied, explained for the person. */
  warnings: string[];
}

export const DEFAULT_IGNORE = [
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'composer.lock',
  'bun.lockb',
  '*.lock',
  '*.min.js',
  '*.min.css',
  '*.map',
  '*.snap',
  'node_modules/**',
  'vendor/**',
  'dist/**',
  'build/**',
  '.next/**',
  '.astro/**',
  'coverage/**',
];

export const DEFAULT_RULES_FILES = [
  'CLAUDE.md',
  'AGENTS.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
  '.tollbar/rules.md',
];

export const CONFIG_FILES = ['.tollbar.yml', '.tollbar.yaml'];

/** Default model and key variable per provider. Providers without a default model require `ai.model`. */
export const PROVIDER_DEFAULTS: Partial<Record<ProviderName, { model?: string; apiKeyEnv?: string; baseUrl?: string }>> = {
  'claude-cli': { model: 'sonnet' },
  anthropic: { model: 'claude-opus-5-5', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  openai: { apiKeyEnv: 'OPENAI_API_KEY', baseUrl: 'https://api.openai.com/v1' },
  openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1' },
  gemini: { apiKeyEnv: 'GEMINI_API_KEY', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  ollama: { baseUrl: 'http://localhost:11434/v1' },
};

function isSeverity(v: unknown): v is Severity {
  return typeof v === 'string' && (SEVERITIES as string[]).includes(v);
}

function commandExists(name: string): boolean {
  const { cmd, args } = resolveCommand(name);
  const r = spawnSync(cmd, [...args, '--version'], { stdio: 'ignore', timeout: 15000, shell: false });
  return r.status === 0;
}

function detectProvider(): ProviderName {
  if (commandExists('claude')) return 'claude-cli';
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
  return 'none';
}

/** Personal settings for every repo on this machine (e.g. work defaults), so nothing has to live in the repo. */
export function userConfigPath(): string {
  return process.env.TOLLBAR_CONFIG || join(homedir(), '.tollbar', 'config.yml');
}

function parseYaml(text: string, label: string): Record<string, any> {
  try {
    return (parse(text) as Record<string, any>) ?? {};
  } catch (err) {
    throw new Error(t(`No pude leer ${label}: ${(err as Error).message}`, `Couldn't read ${label}: ${(err as Error).message}`));
  }
}

function readYaml(path: string, label: string): Record<string, any> | undefined {
  return existsSync(path) ? parseYaml(readFileSync(path, 'utf8'), label) : undefined;
}

// ---------------------------------------------------------------------------
// Trust. A repo's .tollbar.yml comes with the code, so a cloned repo could use it to run a command
// (provider "cli"), send the person's API key to another server (base_url + api_key_env) or turn the
// npm lookup back on at work. Those settings only apply in CI or after `tollbar trust`, which pins
// the file's exact content: if it changes, it has to be trusted again.

const RISKY_AI_KEYS = ['command', 'base_url', 'api_key_env'];
const RISKY_PROVIDERS = ['cli', 'openai-compatible'];

export function trustFilePath(): string {
  return process.env.TOLLBAR_TRUST_FILE || join(homedir(), '.tollbar', 'trusted.json');
}

function trustKey(root: string): string {
  const abs = resolve(root);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function readTrust(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(trustFilePath(), 'utf8')) ?? {};
  } catch {
    return {};
  }
}

function writeTrust(all: Record<string, string>): void {
  mkdirSync(dirname(trustFilePath()), { recursive: true });
  writeFileSync(trustFilePath(), JSON.stringify(all, null, 2) + '\n', 'utf8');
}

export function isCi(): boolean {
  return process.env.GITHUB_ACTIONS === 'true' || process.env.CI === 'true';
}

function repoConfigFile(root: string): { name: string; text: string } | undefined {
  for (const name of CONFIG_FILES) {
    const p = join(root, name);
    if (existsSync(p)) return { name, text: readFileSync(p, 'utf8') };
  }
  return undefined;
}

/** Marks the repo's current .tollbar.yml as trusted (or forgets it with revoke). */
export function trustRepo(root: string, revoke = false): { file?: string; changed: boolean } {
  const all = readTrust();
  const key = trustKey(root);
  if (revoke) {
    const had = key in all;
    delete all[key];
    writeTrust(all);
    return { changed: had };
  }
  const file = repoConfigFile(root);
  if (!file) return { changed: false };
  all[key] = hashText(file.text);
  writeTrust(all);
  return { file: file.name, changed: true };
}

export function isTrusted(root: string, text: string): boolean {
  return readTrust()[trustKey(root)] === hashText(text);
}

/** Drops what an untrusted repo file may not decide, and says why. */
export function restrictRepoConfig(repo: Record<string, any>, user: Record<string, any> | undefined, file: string): { repo: Record<string, any>; warnings: string[] } {
  const out: Record<string, any> = { ...repo };
  const dropped: string[] = [];
  if (repo.ai && typeof repo.ai === 'object') {
    const ai: Record<string, any> = { ...repo.ai };
    for (const key of RISKY_AI_KEYS) {
      if (key in ai) {
        dropped.push(`ai.${key}`);
        delete ai[key];
      }
    }
    if (RISKY_PROVIDERS.includes(ai.provider)) {
      dropped.push(`ai.provider: ${ai.provider}`);
      delete ai.provider;
    }
    out.ai = ai;
  }
  if (user?.check_registry === false && repo.check_registry === true) {
    dropped.push('check_registry: true');
    delete out.check_registry;
  }
  if (!dropped.length) return { repo: out, warnings: [] };
  return {
    repo: out,
    warnings: [
      t(
        `El ${file} de este repo pide ${dropped.join(', ')}. No lo usé: eso puede ejecutar comandos o mandar tus claves a otro lado, y el repo no está marcado como confiable. Si es tuyo o confiás en él: tollbar trust`,
        `This repo's ${file} asks for ${dropped.join(', ')}. Not applied: that can run commands or send your keys elsewhere, and this repo isn't marked as trusted. If it's yours or you trust it: tollbar trust`,
      ),
    ],
  };
}

/** Files the config points at must stay inside the repo (rules are sent to the AI; learnings get written). */
function insideRepo(root: string, p: unknown): boolean {
  if (typeof p !== 'string' || !p || isAbsolute(p)) return false;
  const rel = relative(resolve(root), resolve(root, p));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * The repo's file wins over the personal one. `ai` merges key by key, unless the repo picks another
 * provider (then the personal model, key or URL would not apply). `ignore` and `disabled_rules` add up.
 */
export function mergeConfig(user: Record<string, any>, repo: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...user, ...repo };
  if (user.ai || repo.ai) {
    const sameProvider = !repo.ai?.provider || !user.ai?.provider || repo.ai.provider === user.ai.provider;
    out.ai = sameProvider ? { ...(user.ai ?? {}), ...(repo.ai ?? {}) } : { ...repo.ai };
  }
  for (const key of ['ignore', 'disabled_rules']) {
    if (Array.isArray(user[key]) || Array.isArray(repo[key])) out[key] = [...new Set([...(user[key] ?? []), ...(repo[key] ?? [])])];
  }
  return out;
}

export function loadConfig(root: string): Config {
  const userPath = userConfigPath();
  const user = readYaml(userPath, userPath);
  const file = repoConfigFile(root);
  let repo = file ? parseYaml(file.text, file.name) : undefined;
  let warnings: string[] = [];
  if (repo && file && !isCi() && !isTrusted(root, file.text)) ({ repo, warnings } = restrictRepoConfig(repo, user, file.name));
  const raw = mergeConfig(user ?? {}, repo ?? {});
  const source = [user ? userPath : undefined, file?.name].filter(Boolean).join(' + ') || undefined;
  const rulesFiles = ((raw.rules_files as string[]) ?? DEFAULT_RULES_FILES).filter((f) => insideRepo(root, f));
  const learningsFile = insideRepo(root, raw.learnings_file) ? raw.learnings_file : '.tollbar/learnings.md';

  const language = resolveLanguage(raw.language);
  setLang(language);
  const ai = (raw.ai ?? {}) as Record<string, any>;
  const provider = (ai.provider as ProviderName | undefined) ?? detectProvider();
  if (!(PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(t(`Proveedor de IA "${provider}" no soportado. Opciones: ${PROVIDERS.join(', ')}.`, `AI provider "${provider}" is not supported. Options: ${PROVIDERS.join(', ')}.`));
  }
  const defaults = PROVIDER_DEFAULTS[provider] ?? {};
  const model = ai.model ?? defaults.model;
  if (provider === 'cli' && !ai.command) {
    throw new Error(t('Con provider "cli" tenés que poner ai.command, por ejemplo: "codex exec" o "gemini -p".', 'With provider "cli" you need ai.command, for example "codex exec" or "gemini -p".'));
  }
  if (['openai', 'openrouter', 'gemini', 'ollama', 'openai-compatible'].includes(provider) && !model) {
    throw new Error(t(`Con provider "${provider}" tenés que elegir el modelo en ai.model.`, `With provider "${provider}" you need to choose the model in ai.model.`));
  }
  if (provider === 'openai-compatible' && !ai.base_url) {
    throw new Error(t('Con provider "openai-compatible" tenés que poner ai.base_url (ej. https://api.deepseek.com/v1).', 'With provider "openai-compatible" you need ai.base_url (e.g. https://api.deepseek.com/v1).'));
  }
  const price =
    ai.price && Number.isFinite(Number(ai.price.input)) && Number.isFinite(Number(ai.price.output))
      ? { input: Number(ai.price.input), output: Number(ai.price.output) }
      : undefined;
  const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(ai.effort) ? (ai.effort as Effort) : undefined;
  const budget = raw.budget_usd_month === undefined ? undefined : Number(raw.budget_usd_month);

  return {
    ai: {
      provider,
      model,
      command: ai.command,
      apiKeyEnv: ai.api_key_env ?? defaults.apiKeyEnv,
      baseUrl: ai.base_url ?? defaults.baseUrl,
      effort,
      fallbacks: ai.fallbacks ?? true,
      price,
      verify: ai.verify ?? true,
      timeoutSeconds: Number(ai.timeout_seconds ?? 300),
    },
    budgetUsdMonth: budget !== undefined && Number.isFinite(budget) ? budget : undefined,
    language,
    gate: raw.gate === 'none' ? 'none' : isSeverity(raw.gate) ? raw.gate : 'none',
    minSeverity: isSeverity(raw.min_severity) ? raw.min_severity : 'minor',
    maxFindings: Number(raw.max_findings ?? 7),
    ignore: [...DEFAULT_IGNORE, ...((raw.ignore as string[]) ?? [])],
    disabledRules: (raw.disabled_rules as string[]) ?? [],
    rulesFiles,
    learningsFile,
    checkRegistry: raw.check_registry ?? true,
    source,
    warnings,
  };
}

export const CONFIG_TEMPLATE = `# tollbar: revisión de código con tu propia IA. El costo de la IA va a tu cuenta.
ai:
  # Elegí UNA opción:
  #   claude-cli   tu Claude Code instalado (usa tu suscripción o tu API key)
  #   cli          cualquier comando que lea el prompt por stdin: "codex exec", "gemini -p", "ollama run qwen2.5-coder"
  #   anthropic    API de Anthropic con tu ANTHROPIC_API_KEY
  #   openai       API de OpenAI con tu OPENAI_API_KEY
  #   openrouter   OpenRouter con tu OPENROUTER_API_KEY (cientos de modelos)
  #   gemini       API de Google con tu GEMINI_API_KEY
  #   ollama       modelo local, gratis (más falsas alarmas)
  #   openai-compatible  cualquier API compatible con OpenAI (poné base_url y api_key_env)
  #   none         solo reglas, sin IA
  provider: claude-cli
  model: sonnet
  # anthropic: claude-opus-5-5 (por defecto, revisa mejor) · claude-sonnet-5-5 (más barato) · claude-haiku-5-5 (el más barato)
  # effort: high          # anthropic: low | medium | high | xhigh | max
  # api_key_env: MI_CLAVE # nombre de la variable de entorno con la clave
  # base_url: https://api.deepseek.com/v1
  # price: { input: 2, output: 10 }   # US$ por millón de tokens, para estimar costo con modelos que tollbar no conoce
  verify: true           # segunda pasada que intenta refutar cada hallazgo

# budget_usd_month: 5    # tope mensual en esta máquina: al llegar, revisa solo con reglas

# language: es         # es | en (por defecto: el idioma del sistema)
gate: major              # tollbar review --gate: corta con código 2 si hay algo major o peor
min_severity: minor      # lo que está debajo no se muestra
max_findings: 7          # tope de detalles menores (lo grave se muestra siempre)

ignore:
  - "assets/**"

disabled_rules: []       # ej. [debug-print]

# Archivos con reglas del proyecto que la IA tiene que respetar
rules_files:
  - CLAUDE.md
  - AGENTS.md
  - .tollbar/rules.md

learnings_file: .tollbar/learnings.md
check_registry: true     # busca en npm los paquetes importados para detectar nombres inventados
`;

export const CONFIG_TEMPLATE_EN = `# tollbar: code review with your own AI. AI costs go to your own account.
ai:
  # Pick ONE:
  #   claude-cli   your installed Claude Code (uses your subscription or API key)
  #   cli          any command that reads the prompt on stdin: "codex exec", "gemini -p", "ollama run qwen2.5-coder"
  #   anthropic    Anthropic API with your ANTHROPIC_API_KEY
  #   openai       OpenAI API with your OPENAI_API_KEY
  #   openrouter   OpenRouter with your OPENROUTER_API_KEY (hundreds of models)
  #   gemini       Google API with your GEMINI_API_KEY
  #   ollama       local model, free (more false alarms)
  #   openai-compatible  any OpenAI-compatible API (set base_url and api_key_env)
  #   none         rules only, no AI
  provider: claude-cli
  model: sonnet
  # anthropic: claude-opus-5-5 (default, reviews best) · claude-sonnet-5-5 (cheaper) · claude-haiku-5-5 (cheapest)
  # effort: high          # anthropic: low | medium | high | xhigh | max
  # api_key_env: MY_KEY   # name of the environment variable holding the key
  # base_url: https://api.deepseek.com/v1
  # price: { input: 2, output: 10 }   # US$ per million tokens, to estimate cost for models tollbar doesn't know
  verify: true           # second pass that tries to refute each finding

# budget_usd_month: 5    # monthly cap on this machine: once reached, reviews run with rules only

# language: en           # es | en (default: the system language)
gate: major              # tollbar review --gate: exit 2 if something major or worse shows up
min_severity: minor      # anything below is not shown
max_findings: 7          # cap on minor issues (serious ones are always shown)

ignore:
  - "assets/**"

disabled_rules: []       # e.g. [debug-print]

# Files with project rules the AI must follow
rules_files:
  - CLAUDE.md
  - AGENTS.md
  - .tollbar/rules.md

learnings_file: .tollbar/learnings.md
check_registry: true     # look up imported packages on npm to catch invented names
`;

export function configTemplate(): string {
  return t(CONFIG_TEMPLATE, CONFIG_TEMPLATE_EN);
}

const USER_CONFIG_TEMPLATE = `# tollbar: tu configuración personal, para todos los repos de esta PC.
# Si un repo tiene su propio .tollbar.yml, lo de ese archivo tiene prioridad.
ai:
  provider: claude-cli   # tu Claude Code, con la cuenta en la que estés logueado (también la de tu empresa)
  model: sonnet
# check_registry: false  # no consultar npm por los paquetes importados (en el trabajo: así no salen nombres de paquetes internos)
# language: es           # es | en (por defecto: el idioma del sistema)
# gate: major
# budget_usd_month: 5
`;

const USER_CONFIG_TEMPLATE_EN = `# tollbar: your personal settings, for every repo on this machine.
# If a repo has its own .tollbar.yml, that file wins.
ai:
  provider: claude-cli   # your Claude Code, with whatever account you're logged into (your company's too)
  model: sonnet
# check_registry: false  # don't look up imported packages on npm (at work: internal package names never leave)
# language: en           # es | en (default: the system language)
# gate: major
# budget_usd_month: 5
`;

export function userConfigTemplate(): string {
  return t(USER_CONFIG_TEMPLATE, USER_CONFIG_TEMPLATE_EN);
}
