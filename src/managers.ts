// Hook managers (husky, lefthook, the pre-commit framework): when a repo uses one, tollbar can't put its
// own file in .git/hooks, because the manager owns that file. It runs through the manager's config instead.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { t } from './i18n.ts';
import { VERSION } from './version.ts';

export type HookManager = 'husky' | 'lefthook' | 'pre-commit';
type HookName = 'pre-push' | 'pre-commit';

export interface ManagerInfo {
  manager: HookManager;
  /** Where its hooks are set up, relative to the repo root (husky: the .husky folder). */
  config: string;
}

const LEFTHOOK_FILES = [
  'lefthook.yml', '.lefthook.yml', 'lefthook.yaml', '.lefthook.yaml', '.config/lefthook.yml', '.config/lefthook.yaml',
  'lefthook.json', '.lefthook.json', 'lefthook.toml', '.lefthook.toml',
];
const PRE_COMMIT_CONFIG = '.pre-commit-config.yaml';
/** Hook ids in tollbar's .pre-commit-hooks.yaml. */
export const PRE_COMMIT_IDS: Record<HookName, string> = { 'pre-commit': 'tollbar', 'pre-push': 'tollbar-pre-push' };
export const REPO_URL = 'https://github.com/ernestojost/tollbar';

/** The hook manager this repo uses, if any. */
export function hookManager(root: string, hooksPath?: string): ManagerInfo | undefined {
  const husky = { manager: 'husky', config: '.husky' } as const;
  if (hooksPath && /(^|[\\/])\.husky([\\/]|$)/.test(hooksPath)) return husky;
  const lefthook = LEFTHOOK_FILES.find((f) => existsSync(join(root, f)));
  if (lefthook) return { manager: 'lefthook', config: lefthook };
  if (existsSync(join(root, PRE_COMMIT_CONFIG))) return { manager: 'pre-commit', config: PRE_COMMIT_CONFIG };
  if (existsSync(join(root, '.husky'))) return husky;
  return undefined;
}

/** The file that would run tollbar for this hook. */
export function managerFile(m: ManagerInfo, name: HookName): string {
  return m.manager === 'husky' ? `.husky/${name}` : m.config;
}

/** Whether the manager's config already runs tollbar for this hook, and with --ai. */
export function managerCalls(root: string, m: ManagerInfo, name: HookName): { ai: boolean } | undefined {
  let text: string;
  try {
    text = readFileSync(join(root, managerFile(m, name)), 'utf8');
  } catch {
    return undefined;
  }
  const hasAi = (s: string) => /(^|\s)--ai(\s|$)/.test(s);
  if (m.manager === 'pre-commit') {
    try {
      const cfg = parse(text) as { repos?: Array<{ repo?: string; hooks?: Array<{ id?: string; entry?: string; args?: unknown[] }> }> } | null;
      for (const repo of cfg?.repos ?? []) {
        for (const h of repo?.hooks ?? []) {
          const ours = String(repo.repo ?? '').includes('tollbar') && h?.id === PRE_COMMIT_IDS[name];
          const local = typeof h?.entry === 'string' && h.entry.includes(`tollbar hook ${name}`);
          if (ours || local) return { ai: [h.entry ?? '', ...(Array.isArray(h.args) ? h.args : [])].some((a) => hasAi(String(a))) };
        }
      }
    } catch {
      // a config pre-commit itself would reject: nothing to read
    }
    return undefined;
  }
  const call = new RegExp(`tollbar hook ${name}([^\\n]*)`).exec(text);
  return call ? { ai: hasAi(call[1]) } : undefined;
}

const indent = (s: string) => s.replace(/^/gm, '    ');

/** What to add to the manager's config so it runs tollbar, ready to paste. */
export function managerSnippet(m: ManagerInfo, name: HookName, ai: boolean): string {
  const cmd = `tollbar hook ${name}${ai ? ' --ai' : ''}`;
  if (m.manager === 'husky') {
    // Skipped (not failed) on a machine without tollbar, so the line can be committed for the whole team.
    const line = `if command -v tollbar >/dev/null 2>&1; then ${cmd} || exit 1; fi`;
    return t(`Este repo usa husky. Agregá esta línea a .husky/${name}:`, `This repo uses husky. Add this line to .husky/${name}:`) + `\n${indent(line)}`;
  }
  if (m.manager === 'lefthook') {
    if (!/\.ya?ml$/.test(m.config)) {
      return t(
        `Este repo usa lefthook. En ${m.config}, agregá un comando en ${name} que corra: ${cmd}${name === 'pre-push' ? ' (con use_stdin: true)' : ''}`,
        `This repo uses lefthook. In ${m.config}, add a ${name} command that runs: ${cmd}${name === 'pre-push' ? ' (with use_stdin: true)' : ''}`,
      );
    }
    const yaml = [`${name}:`, '  commands:', '    tollbar:', `      run: ${cmd}`, ...(name === 'pre-push' ? ['      use_stdin: true'] : [])].join('\n');
    return (
      t(`Este repo usa lefthook. Agregá esto a ${m.config} (si ya hay una sección ${name}, va adentro de sus commands):`, `This repo uses lefthook. Add this to ${m.config} (if there's already a ${name} section, it goes under its commands):`) +
      `\n${indent(yaml)}`
    );
  }
  const yaml = [`- repo: ${REPO_URL}`, `  rev: v${VERSION}`, '  hooks:', `    - id: ${PRE_COMMIT_IDS[name]}`, ...(ai ? ['      args: [--ai]'] : [])].join('\n');
  return (
    t(`Este repo usa pre-commit. Agregá esto a la lista repos de ${m.config}:`, `This repo uses pre-commit. Add this to the repos list in ${m.config}:`) +
    `\n${indent(yaml)}` +
    (name === 'pre-push' ? t('\n  Y una vez por clon: pre-commit install --hook-type pre-push', '\n  And once per clone: pre-commit install --hook-type pre-push') : '')
  );
}
