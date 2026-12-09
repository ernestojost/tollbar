import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { estimateCost, knownPrice } from './budget.ts';
import type { AiConfig } from './config.ts';
import type { LlmDriver, LlmRequest, LlmResponse } from './types.ts';
import { t } from './i18n.ts';
import { resolveCommand } from './which.ts';

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function run(cmd: string, args: string[], input: string, timeoutMs: number, shell: boolean): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // TOLLBAR_INNER tells a tollbar hook inside the child that it is tollbar's own call (never review it).
    const env = { ...process.env, TOLLBAR_INNER: '1' };
    const child = spawn(cmd, args, { cwd: tmpdir(), shell, windowsHide: true, timeout: timeoutMs, env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (err) => reject(new Error(t(`No pude ejecutar "${cmd}": ${err.message}`, `Couldn't run "${cmd}": ${err.message}`))));
    child.on('close', (code, signal) => {
      if (signal) reject(new Error(t(`"${cmd}" tardó más de ${Math.round(timeoutMs / 1000)} s y se cortó.`, `"${cmd}" took longer than ${Math.round(timeoutMs / 1000)} s and was stopped.`)));
      else resolve({ stdout, stderr, code });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input, 'utf8');
  });
}

/** Pulls the first JSON object out of free text (for providers without structured output). */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {}
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {}
  }
  throw new Error(t('La IA no devolvió un JSON válido.', "The AI didn't return valid JSON."));
}

function fullPrompt(req: LlmRequest): string {
  return req.prefix ? `${req.prefix}\n\n${req.prompt}` : req.prompt;
}

function jsonInstruction(schema: Record<string, unknown>): string {
  return `Reply ONLY with a valid JSON object that matches this JSON Schema, with no text before or after:\n${JSON.stringify(schema)}`;
}

// ---------------------------------------------------------------------------
// Claude Code headless: whatever account the person is logged into (subscription or API key)

/**
 * Settings that decide which account and endpoint Claude Code talks to. Company setups often put them
 * in ~/.claude/settings.json (Bedrock, Vertex, an internal gateway, an API key helper). tollbar runs
 * claude with `--setting-sources ""` so the person's hooks, plugins and MCP servers stay out of the
 * review; these keys are handed back with `--settings` so the call still goes where it should.
 * Managed (company-wide) settings always apply on their own.
 */
const AUTH_SETTING_KEYS = ['env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'forceLoginMethod', 'forceLoginOrgUUID'];

export function claudeAuthSettings(configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')): Record<string, unknown> | undefined {
  const path = join(configDir, 'settings.json');
  if (!existsSync(path)) return undefined;
  let all: Record<string, unknown>;
  try {
    all = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  const picked: Record<string, unknown> = {};
  for (const key of AUTH_SETTING_KEYS) {
    const v = all?.[key];
    if (v === undefined || v === null) continue;
    if (key === 'env' && (typeof v !== 'object' || !Object.keys(v as object).length)) continue;
    picked[key] = v;
  }
  return Object.keys(picked).length ? picked : undefined;
}

function claudeCli(cfg: AiConfig): LlmDriver {
  return {
    name: `claude-cli (${cfg.model ?? 'default'})`,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const args = [
        '-p',
        '--output-format', 'json',
        '--tools', '',
        '--strict-mcp-config',
        '--setting-sources', '',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--system-prompt', req.system,
        '--json-schema', JSON.stringify(req.schema),
      ];
      // Through a private temp file, never on the command line: other users can read process arguments.
      const auth = claudeAuthSettings();
      const authDir = auth ? mkdtempSync(join(tmpdir(), 'tollbar-')) : undefined;
      if (auth && authDir) {
        const file = join(authDir, 'settings.json');
        writeFileSync(file, JSON.stringify(auth), { encoding: 'utf8', mode: 0o600 });
        args.push('--settings', file);
      }
      if (cfg.model) args.push('--model', cfg.model);
      if (cfg.effort) args.push('--effort', cfg.effort);
      let r: RunResult;
      try {
        const claude = resolveCommand('claude');
        r = await run(claude.cmd, [...claude.args, ...args], fullPrompt(req), cfg.timeoutSeconds * 1000, false);
      } finally {
        if (authDir) rmSync(authDir, { recursive: true, force: true });
      }
      let j: any;
      try {
        j = JSON.parse(r.stdout);
      } catch {
        throw new Error(t(`claude no devolvió JSON (código ${r.code}): `, `claude didn't return JSON (code ${r.code}): `) + (r.stderr || r.stdout).trim().slice(0, 400));
      }
      if (j.is_error || j.subtype !== 'success') {
        throw new Error(t(`claude devolvió un error: `, `claude returned an error: `) + String(j.result ?? j.api_error_status ?? j.subtype).slice(0, 400));
      }
      const data = j.structured_output ?? extractJson(String(j.result ?? ''));
      const usage = j.usage ?? {};
      return {
        data,
        costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : undefined,
        inputTokens:
          (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
        model: mainModel(j.modelUsage),
      };
    },
  };
}

/**
 * The model that answered, from claude's modelUsage. Claude Code also calls a small model on its own
 * (haiku, listed first at times): the one that answered is the one that wrote the most.
 */
export function mainModel(usage: Record<string, { outputTokens?: number }> | undefined): string | undefined {
  let best: string | undefined;
  let most = -1;
  for (const [model, u] of Object.entries(usage ?? {})) {
    const out = Number(u?.outputTokens ?? 0);
    if (out > most) {
      best = model;
      most = out;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Any command that reads the prompt on stdin and prints the answer (codex exec, gemini -p, ollama run ...)

function genericCli(cfg: AiConfig): LlmDriver {
  const command = cfg.command ?? '';
  return {
    name: `cli (${command})`,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const prompt = `${req.system}\n\n${fullPrompt(req)}\n\n${jsonInstruction(req.schema)}`;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await run(command, [], prompt, cfg.timeoutSeconds * 1000, true);
        if (r.code !== 0 && !r.stdout.trim()) {
          throw new Error(t(`"${command}" terminó con código ${r.code}: `, `"${command}" exited with code ${r.code}: `) + r.stderr.trim().slice(0, 400));
        }
        try {
          return { data: extractJson(r.stdout) };
        } catch (err) {
          lastErr = err as Error;
        }
      }
      throw lastErr ?? new Error(t('La IA no respondió.', "The AI didn't answer."));
    },
  };
}

// ---------------------------------------------------------------------------
// Anthropic API through the official SDK

/** Models where the server-side refusal fallback applies (security reviews can trip safety classifiers). */
const FALLBACK_MODELS = /^claude-(opus-5|fable-5|mythos-5|sonnet-5-5)/;
/** Older models that reject the effort parameter. */
const NO_EFFORT_MODELS = /^claude-(haiku-4-5|sonnet-4-5|opus-4-[01]|3)/;

function anthropicApi(cfg: AiConfig): LlmDriver {
  const model = cfg.model ?? 'claude-sonnet-5-5';
  const apiKey = cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
  if (cfg.apiKeyEnv && cfg.apiKeyEnv !== 'ANTHROPIC_API_KEY' && !apiKey) {
    throw new Error(t(`La variable ${cfg.apiKeyEnv} está vacía: ahí tiene que estar tu API key de Anthropic.`, `The variable ${cfg.apiKeyEnv} is empty: it must hold your Anthropic API key.`));
  }
  // Without an explicit key the SDK resolves ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
  const client = new Anthropic({
    ...(apiKey ? { apiKey } : {}),
    ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}),
    timeout: cfg.timeoutSeconds * 1000,
    maxRetries: 2,
  });
  const useFallbacks = cfg.fallbacks && FALLBACK_MODELS.test(model);
  const effort = cfg.effort ?? (NO_EFFORT_MODELS.test(model) ? undefined : 'high');

  return {
    name: `anthropic (${model})`,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const content: Anthropic.Beta.BetaTextBlockParam[] = [];
      if (req.prefix) content.push({ type: 'text', text: req.prefix, cache_control: { type: 'ephemeral' } });
      content.push({ type: 'text', text: req.prompt });

      let message: Anthropic.Beta.BetaMessage;
      try {
        const stream = client.beta.messages.stream({
          model,
          max_tokens: 64000,
          system: req.system,
          messages: [{ role: 'user', content }],
          output_config: {
            ...(effort ? { effort } : {}),
            format: { type: 'json_schema', schema: req.schema },
          },
          ...(useFallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        });
        message = await stream.finalMessage();
      } catch (err) {
        if (err instanceof Anthropic.AuthenticationError) {
          throw new Error(t('Anthropic rechazó la API key (401). Revisá ANTHROPIC_API_KEY o ai.api_key_env.', 'Anthropic rejected the API key (401). Check ANTHROPIC_API_KEY or ai.api_key_env.'));
        }
        if (err instanceof Anthropic.PermissionDeniedError) {
          throw new Error(t(`Tu cuenta de Anthropic no tiene acceso a ${model} (403).`, `Your Anthropic account has no access to ${model} (403).`));
        }
        if (err instanceof Anthropic.NotFoundError) {
          throw new Error(t(`Anthropic no encuentra el modelo "${model}" (404). Revisá ai.model.`, `Anthropic can't find the model "${model}" (404). Check ai.model.`));
        }
        if (err instanceof Anthropic.RateLimitError) {
          throw new Error(t('Anthropic: límite de uso alcanzado (429). Probá en un rato o con un modelo más chico.', 'Anthropic: rate limit reached (429). Try again later or with a smaller model.'));
        }
        if (err instanceof Anthropic.BadRequestError) {
          throw new Error(t(`Anthropic rechazó el pedido (400): `, `Anthropic rejected the request (400): `) + err.message.slice(0, 300));
        }
        if (err instanceof Anthropic.APIError) {
          throw new Error(t(`Error de la API de Anthropic${err.status ? ` (${err.status})` : ''}: `, `Anthropic API error${err.status ? ` (${err.status})` : ''}: `) + err.message.slice(0, 300));
        }
        throw err;
      }

      if (message.stop_reason === 'refusal') {
        const cat = message.stop_details && 'category' in message.stop_details ? message.stop_details.category : null;
        throw new Error(t(`el modelo se negó a revisar este cambio${cat ? ` (filtro de seguridad: ${cat})` : ''}`, `the model declined to review this change${cat ? ` (safety filter: ${cat})` : ''}`));
      }
      if (message.stop_reason === 'max_tokens') throw new Error(t('la respuesta de la IA quedó cortada (max_tokens).', "the AI's answer was cut off (max_tokens)."));

      const text = message.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');
      const u = message.usage;
      const usage = {
        input: u.input_tokens,
        output: u.output_tokens,
        cacheRead: u.cache_read_input_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
      };
      const price = knownPrice(message.model ?? model, cfg.price);
      return {
        data: extractJson(text),
        costUsd: price ? estimateCost(price, usage) : undefined,
        inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
        outputTokens: usage.output,
        model: message.model,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// OpenAI-compatible chat completions: OpenAI, OpenRouter, Gemini, Ollama, DeepSeek, Groq...

type ResponseFormatMode = 'json_schema' | 'json_object' | 'none';

function openaiCompatible(cfg: AiConfig): LlmDriver {
  const base = (cfg.baseUrl ?? '').replace(/\/+$/, '');
  const key = cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
  if (cfg.apiKeyEnv && !key && cfg.provider !== 'ollama') {
    throw new Error(t(`La variable ${cfg.apiKeyEnv} está vacía: ahí tiene que estar tu API key de ${cfg.provider}.`, `The variable ${cfg.apiKeyEnv} is empty: it must hold your ${cfg.provider} API key.`));
  }
  let mode: ResponseFormatMode = 'json_schema';

  async function post(req: LlmRequest, m: ResponseFormatMode): Promise<Response> {
    const user = m === 'json_schema' ? fullPrompt(req) : `${fullPrompt(req)}\n\n${jsonInstruction(req.schema)}`;
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: user },
      ],
    };
    if (m === 'json_schema') {
      body.response_format = { type: 'json_schema', json_schema: { name: 'tollbar_review', schema: req.schema, strict: true } };
    } else if (m === 'json_object') body.response_format = { type: 'json_object' };
    return fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(cfg.provider === 'openrouter' ? { 'x-title': 'tollbar' } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.timeoutSeconds * 1000),
    });
  }

  return {
    name: `${cfg.provider} (${cfg.model})`,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      let res: Response;
      try {
        res = await post(req, mode);
        // Providers that don't support structured output answer 400/422: step down to plain JSON, then to no format.
        while ((res.status === 400 || res.status === 422) && mode !== 'none') {
          mode = mode === 'json_schema' ? 'json_object' : 'none';
          res = await post(req, mode);
        }
      } catch (err) {
        const e = err as Error;
        if (e.name === 'TimeoutError') throw new Error(t(`${cfg.provider} tardó más de ${cfg.timeoutSeconds} s.`, `${cfg.provider} took longer than ${cfg.timeoutSeconds} s.`));
        throw new Error(t(`No pude conectar con ${base}: ${e.message}${cfg.provider === 'ollama' ? ' (¿está corriendo "ollama serve"?)' : ''}`, `Couldn't connect to ${base}: ${e.message}${cfg.provider === 'ollama' ? ' (is "ollama serve" running?)' : ''}`));
      }
      const raw = await res.text();
      if (!res.ok) {
        const hint = res.status === 401 ? t(' Revisá la API key.', ' Check the API key.') : res.status === 404 ? t(' Revisá ai.model y ai.base_url.', ' Check ai.model and ai.base_url.') : '';
        throw new Error(t(`${cfg.provider} respondió ${res.status}.${hint} `, `${cfg.provider} answered ${res.status}.${hint} `) + raw.slice(0, 300));
      }
      let j: any;
      try {
        j = JSON.parse(raw);
      } catch {
        throw new Error(t(`${cfg.provider} no devolvió JSON: `, `${cfg.provider} didn't return JSON: `) + raw.slice(0, 200));
      }
      const choice = j.choices?.[0];
      const text = choice?.message?.content ?? '';
      if (!text && choice?.message?.refusal) throw new Error(t(`el modelo se negó: `, `the model declined: `) + String(choice.message.refusal).slice(0, 200));
      if (choice?.finish_reason === 'length') throw new Error(t('la respuesta de la IA quedó cortada (límite de tokens).', "the AI's answer was cut off (token limit)."));
      const input = j.usage?.prompt_tokens ?? 0;
      const output = j.usage?.completion_tokens ?? 0;
      const price = knownPrice(cfg.model, cfg.price);
      return {
        data: extractJson(String(text)),
        costUsd: price ? estimateCost(price, { input, output }) : undefined,
        inputTokens: input,
        outputTokens: output,
        model: j.model ?? cfg.model,
      };
    },
  };
}

export function makeDriver(cfg: AiConfig): LlmDriver | null {
  switch (cfg.provider) {
    case 'claude-cli':
      return claudeCli(cfg);
    case 'cli':
      return genericCli(cfg);
    case 'anthropic':
      return anthropicApi(cfg);
    case 'openai':
    case 'openrouter':
    case 'gemini':
    case 'ollama':
    case 'openai-compatible':
      return openaiCompatible(cfg);
    default:
      return null;
  }
}
