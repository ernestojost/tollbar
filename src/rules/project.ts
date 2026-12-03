import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import type { RuleContext } from './common.ts';

/**
 * What a JS/TS project declares about its imports, so the imports rule doesn't call a package
 * "missing" when it is a path alias, a folder under baseUrl, a dependency of the monorepo root,
 * another package of the same workspace, or a package that lives in a private registry.
 */

/** JSON with comments and trailing commas, as tsconfig.json and jsconfig.json allow. */
export function parseJsonc(text: string): any {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === '\\') out += text[++i] ?? '';
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export interface Aliases {
  /** "components/*" becomes "components/"; "@app" stays exact. */
  prefixes: string[];
  exact: Set<string>;
  /** Repo-relative folder that bare imports may resolve from (compilerOptions.baseUrl). */
  baseDir?: string;
}

const NO_ALIASES: Aliases = { prefixes: [], exact: new Set() };

function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/** Reads a tsconfig/jsconfig and the relative configs it extends (up to 5 levels). */
function readTsconfig(path: string, ctx: RuleContext, depth = 0): { paths: Record<string, unknown>; baseDir?: string } {
  const raw = ctx.readFile(path);
  if (!raw || depth > 5) return { paths: {} };
  let j: any;
  try {
    j = parseJsonc(raw);
  } catch {
    return { paths: {} };
  }
  let inherited: { paths: Record<string, unknown>; baseDir?: string } = { paths: {} };
  const ext = typeof j?.extends === 'string' ? j.extends : undefined;
  if (ext && (ext.startsWith('./') || ext.startsWith('../'))) {
    const target = posix.normalize(posix.join(dirOf(path), ext.endsWith('.json') ? ext : `${ext}.json`));
    if (!target.startsWith('..')) inherited = readTsconfig(target, ctx, depth + 1);
  }
  const opts = j?.compilerOptions ?? {};
  const baseDir = typeof opts.baseUrl === 'string' ? posix.normalize(posix.join(dirOf(path), opts.baseUrl)).replace(/^\.$/, '') : inherited.baseDir;
  return { paths: { ...inherited.paths, ...(opts.paths && typeof opts.paths === 'object' ? opts.paths : {}) }, baseDir };
}

/** Aliases from the nearest tsconfig.json or jsconfig.json above the file. */
export function aliasesFor(filePath: string, ctx: RuleContext, cache: Map<string, Aliases>): Aliases {
  let dir = dirOf(filePath);
  for (;;) {
    if (cache.has(dir)) return cache.get(dir)!;
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const path = dir ? `${dir}/${name}` : name;
      if (ctx.readFile(path) === null) continue;
      const { paths, baseDir } = readTsconfig(path, ctx);
      const a: Aliases = { prefixes: [], exact: new Set(), baseDir };
      for (const key of Object.keys(paths)) {
        if (key.endsWith('*')) a.prefixes.push(key.slice(0, -1));
        else a.exact.add(key);
      }
      cache.set(dir, a);
      return a;
    }
    if (!dir) {
      cache.set('', NO_ALIASES);
      return NO_ALIASES;
    }
    dir = dirOf(dir);
  }
}

const RESOLVE_EXT = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.d.ts', '.json', '.vue', '.svelte'];

/** Whether a bare import is really a path: an alias, or a file or folder under baseUrl. */
export function isLocalImport(spec: string, a: Aliases, root: string): boolean {
  if (a.exact.has(spec) || a.prefixes.some((p) => p && spec.startsWith(p))) return true;
  if (a.baseDir !== undefined) {
    const first = spec.split('/')[0];
    const base = join(root, a.baseDir);
    if (RESOLVE_EXT.some((e) => existsSync(join(base, first + e)))) return true;
  }
  return false;
}

/** Names of every package in the repo (workspaces), from the tracked package.json files. */
export function workspacePackages(root: string): Set<string> {
  const names = new Set<string>();
  const r = spawnSync('git', ['ls-files', '-z', '--', 'package.json', ':(glob)**/package.json'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) return names;
  for (const rel of r.stdout.split('\0').filter(Boolean).slice(0, 2000)) {
    if (rel.includes('node_modules/')) continue;
    try {
      const j = JSON.parse(readFileSync(join(root, rel), 'utf8'));
      if (typeof j.name === 'string') names.add(j.name);
    } catch {
      // unreadable package.json: skip it
    }
  }
  return names;
}

export interface NpmrcInfo {
  /** Scopes served by another registry (e.g. "@acme" from "@acme:registry=https://npm.acme.local"). */
  privateScopes: string[];
  /** The default registry isn't the public one (a company mirror). */
  customRegistry: boolean;
}

export function parseNpmrc(text: string): NpmrcInfo {
  const out: NpmrcInfo = { privateScopes: [], customRegistry: false };
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || l.startsWith('#') || l.startsWith(';')) continue;
    const scoped = /^(@[\w.-]+):registry\s*=\s*(\S+)/i.exec(l);
    if (scoped) {
      if (!/registry\.npmjs\.org/i.test(scoped[2])) out.privateScopes.push(scoped[1].toLowerCase());
      continue;
    }
    const def = /^registry\s*=\s*(\S+)/i.exec(l);
    if (def && !/registry\.npmjs\.org/i.test(def[1])) out.customRegistry = true;
  }
  return out;
}

/** The repo's .npmrc and the person's ~/.npmrc, combined. */
export function npmrcInfo(root: string, home = homedir()): NpmrcInfo {
  const all: NpmrcInfo = { privateScopes: [], customRegistry: false };
  for (const p of [join(root, '.npmrc'), join(home, '.npmrc')]) {
    if (!existsSync(p)) continue;
    try {
      const i = parseNpmrc(readFileSync(p, 'utf8'));
      all.privateScopes.push(...i.privateScopes);
      all.customRegistry ||= i.customRegistry;
    } catch {
      // unreadable: ignore
    }
  }
  return all;
}

export function isPrivatePackage(name: string, n: NpmrcInfo): boolean {
  if (n.customRegistry) return true;
  const scope = name.startsWith('@') ? name.split('/')[0].toLowerCase() : '';
  return Boolean(scope) && n.privateScopes.includes(scope);
}
