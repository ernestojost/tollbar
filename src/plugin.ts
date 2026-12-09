// The Claude Code plugin (plugin/ in the repo, installed as tollbar@tollbar): what the CLI needs to know
// about it. The plugin only runs `tollbar hook <event>` with TOLLBAR_PLUGIN set (plugin/scripts/run.mjs).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { claudeHookIn } from './hook.ts';
import { VERSION } from './version.ts';

export const PLUGIN_ID = 'tollbar@tollbar';
export const PLUGIN_INSTALL = ['claude plugin marketplace add ernestojost/tollbar', `claude plugin install ${PLUGIN_ID}`];

const isOn = (v: unknown) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());

/** Set when the hook was started by the plugin: its version and whether its "ai" option is on. */
export function pluginCall(env: NodeJS.ProcessEnv = process.env): { version: string; ai: boolean } | undefined {
  const version = env.TOLLBAR_PLUGIN?.trim();
  return version ? { version, ai: isOn(env.CLAUDE_PLUGIN_OPTION_AI) } : undefined;
}

/** ~/.tollbar/plugin.json: the plugin's last session start (its version, mode, and this CLI's version). */
export function pluginFile(): string {
  return process.env.TOLLBAR_PLUGIN_FILE || join(homedir(), '.tollbar', 'plugin.json');
}

export interface PluginBeat {
  plugin: string;
  cli: string;
  ai: boolean;
  at: string;
}

/** Notes that the plugin just started a session. Never throws: a session start must never fail. */
export function writePluginBeat(call: { version: string; ai: boolean }): void {
  try {
    const path = pluginFile();
    mkdirSync(dirname(path), { recursive: true });
    const beat: PluginBeat = { plugin: call.version, cli: VERSION, ai: call.ai, at: new Date().toISOString() };
    writeFileSync(path, JSON.stringify(beat) + '\n', 'utf8');
  } catch {
    // nothing to do: the plugin's launcher then says once that the CLI looks old
  }
}

export function readPluginBeat(): PluginBeat | undefined {
  try {
    const b = JSON.parse(readFileSync(pluginFile(), 'utf8'));
    return typeof b?.plugin === 'string' && typeof b?.at === 'string' ? { plugin: b.plugin, cli: String(b.cli ?? ''), ai: b.ai === true, at: b.at } : undefined;
  } catch {
    return undefined;
  }
}

function userClaudeDir(): string {
  return resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
}

/** The settings files Claude Code loads for a folder, most specific first: local, project, user. */
function settingsFiles(projectDir: string): Array<{ path: string; scope: 'local' | 'project' | 'user' }> {
  return [
    { path: join(projectDir, '.claude', 'settings.local.json'), scope: 'local' },
    { path: join(projectDir, '.claude', 'settings.json'), scope: 'project' },
    { path: join(userClaudeDir(), 'settings.json'), scope: 'user' },
  ];
}

/** tollbar's own Stop hook in the settings Claude Code loads for this folder, if it is there. */
export function settingsHookFor(projectDir: string): { path: string; ai: boolean; session: boolean } | undefined {
  for (const { path } of settingsFiles(projectDir)) {
    const h = claudeHookIn(path);
    if (h) return { path, ...h };
  }
  return undefined;
}

/**
 * Whether the plugin is turned on for this folder: enabledPlugins in the local, project, then user
 * settings; the first file that mentions it decides. undefined: no file mentions it (not installed).
 */
export function pluginEnabled(projectDir?: string): { enabled: boolean; path: string; scope: 'local' | 'project' | 'user' } | undefined {
  const files = projectDir ? settingsFiles(projectDir) : settingsFiles('').filter((f) => f.scope === 'user');
  for (const { path, scope } of files) {
    let v: unknown;
    try {
      v = JSON.parse(readFileSync(path, 'utf8'))?.enabledPlugins?.[PLUGIN_ID];
    } catch {
      continue; // missing or broken: as if it said nothing
    }
    if (typeof v === 'boolean') return { enabled: v, path, scope };
  }
  return undefined;
}
