import { builtinModules } from 'node:module';
import type { Finding } from '../types.ts';
import { clip, ext, JS_EXT, ruleFinding, type Rule, type RuleContext } from './common.ts';
import { L, t } from '../i18n.ts';
import { aliasesFor, isLocalImport, isPrivatePackage, npmrcInfo, workspacePackages, type Aliases, type NpmrcInfo } from './project.ts';

const IMPORT_RE =
  /(?:(?<![@\w.$])import\s+(?:type\s+)?(?:[\w*{}\s,]+\s+from\s+)?|\bimport\s*\(\s*|\brequire\s*\(\s*|\bexport\s+(?:\*|\{[^}]*\})\s+from\s+)['"]([^'"]+)['"]/g;

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

/** Returns the npm package name for a bare import, or null for relative, aliased or virtual imports. */
export function packageName(spec: string): string | null {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#') || spec.startsWith('~')) return null;
  if (spec.startsWith('@/') || spec.startsWith('$') || spec.includes(':')) return null; // aliases, virtual:, astro:, node:, http:
  if (/^[A-Z]/.test(spec)) return null;
  const parts = spec.split('/');
  const name = spec.startsWith('@') ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null) : parts[0];
  if (!name || BUILTINS.has(name)) return null;
  if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name)) return null;
  return name;
}

interface PackageJson {
  path: string;
  deps: Set<string>;
  workspaceNames: Set<string>;
}

const registryCache = new Map<string, Promise<boolean | null>>();

/** true = exists, false = does not exist, null = could not check. */
export function existsInNpm(name: string): Promise<boolean | null> {
  let p = registryCache.get(name);
  if (!p) {
    const url = `https://registry.npmjs.org/${name.replace('/', '%2f')}`;
    p = fetch(url, { method: 'GET', headers: { accept: 'application/vnd.npm.install-v1+json' }, signal: AbortSignal.timeout(8000) })
      .then((r) => (r.status === 404 ? false : r.ok ? true : null))
      .catch(() => null);
    registryCache.set(name, p);
  }
  return p;
}

function readPackageJson(pjPath: string, ctx: RuleContext, cache: Map<string, PackageJson | null>): PackageJson | null {
  if (!cache.has(pjPath)) {
    const raw = ctx.readFile(pjPath);
    let pj: PackageJson | null = null;
    if (raw) {
      try {
        const j = JSON.parse(raw);
        const deps = new Set<string>();
        for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          for (const d of Object.keys(j[key] ?? {})) deps.add(d);
        }
        const workspaceNames = new Set<string>();
        if (j.name) workspaceNames.add(j.name);
        pj = { path: pjPath, deps, workspaceNames };
      } catch {
        pj = null;
      }
    }
    cache.set(pjPath, pj);
  }
  return cache.get(pjPath) ?? null;
}

/**
 * The nearest package.json above the file, with the dependencies of every package.json further up
 * added in: in a monorepo, shared dependencies usually live only in the root one.
 */
function findPackageJson(filePath: string, ctx: RuleContext, cache: Map<string, PackageJson | null>): PackageJson | null {
  const parts = filePath.split('/');
  parts.pop();
  let nearest: PackageJson | null = null;
  const deps = new Set<string>();
  const names = new Set<string>();
  for (;;) {
    const dir = parts.join('/');
    const pj = readPackageJson(dir ? `${dir}/package.json` : 'package.json', ctx, cache);
    if (pj) {
      nearest ??= pj;
      for (const d of pj.deps) deps.add(d);
      for (const n of pj.workspaceNames) names.add(n);
    }
    if (!dir) break;
    parts.pop();
  }
  return nearest ? { path: nearest.path, deps, workspaceNames: names } : null;
}

/** Whether position i of a line falls inside a quoted string that opened earlier on the same line. */
export function insideString(line: string, i: number): boolean {
  let quote: string | null = null;
  for (let k = 0; k < i; k++) {
    const c = line[k];
    if (quote) {
      if (c === '\\') k++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '/' && line[k + 1] === '/') return false; // the rest is a comment
  }
  return quote !== null;
}

export function makeImportsRule(): Rule {
  const pjCache = new Map<string, PackageJson | null>();
  const aliasCache = new Map<string, Aliases>();
  let workspace: Set<string> | undefined;
  let npmrc: NpmrcInfo | undefined;
  return {
    id: 'phantom-import',
    async check(file, ctx) {
      if (!JS_EXT.has(ext(file.path)) || file.status === 'deleted') return [];
      const pj = findPackageJson(file.path, ctx, pjCache);
      if (!pj) return [];
      const aliases = aliasesFor(file.path, ctx, aliasCache);
      workspace ??= workspacePackages(ctx.root);
      npmrc ??= npmrcInfo(ctx.root);
      const seen = new Set<string>();
      const out: Finding[] = [];
      for (const l of file.added) {
        IMPORT_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = IMPORT_RE.exec(l.text))) {
          if (insideString(l.text, m.index)) continue; // an import written inside a string (fixtures, docs, codegen)
          const name = packageName(m[1]);
          if (!name || seen.has(name) || pj.deps.has(name) || pj.workspaceNames.has(name) || workspace.has(name)) continue;
          if (name.startsWith('@types/') || isLocalImport(m[1], aliases, ctx.root)) continue;
          seen.add(name);
          // Packages from a private registry are never looked up on the public one (their names stay inside).
          const internal = isPrivatePackage(name, npmrc);
          const exists = ctx.checkRegistry && !internal ? await existsInNpm(name) : null;
          if (exists === false) {
            out.push(
              ruleFinding({
                rule: 'phantom-import',
                file: file.path,
                line: l.n,
                severity: 'critical',
                category: 'ai-slop',
                title: t(`El paquete "${name}" no existe en npm`, `The package "${name}" doesn't exist on npm`),
                explanation: L('El código importa un paquete que no existe. Suele pasar cuando la IA inventa un nombre. Es peligroso: alguien puede publicar un paquete con ese nombre y meter código malicioso (se llama slopsquatting).', 'The code imports a package that doesn\'t exist. It usually happens when the AI invents a name. It\'s dangerous: someone can publish a package with that name and ship malicious code (it\'s called slopsquatting).'),
                fix: t(`Buscá el paquete correcto (o si es un archivo propio, usá una ruta relativa como "./${name}"). No instales "${name}" sin revisar qué es.`, `Find the right package (or, if it's your own file, use a relative path like "./${name}"). Don't install "${name}" without checking what it is.`),
                evidence: clip(l.text),
              }),
            );
          } else {
            out.push(
              ruleFinding({
                rule: 'undeclared-import',
                file: file.path,
                line: l.n,
                // Without the registry check (work setups, private packages) it can't be told apart from
                // something the build resolves another way, so it informs instead of blocking.
                severity: ctx.checkRegistry && !internal ? 'major' : 'minor',
                category: 'bug',
                title: t(`Se usa "${name}" pero no está en ${pj.path}`, `"${name}" is used but isn't in ${pj.path}`),
                explanation: L('El paquete no figura en las dependencias. En tu máquina puede andar porque está instalado de rebote, pero en el servidor o en otra máquina el build se rompe.', 'The package isn\'t in the dependencies. It may work on your machine because it\'s installed indirectly, but on the server or another machine the build breaks.'),
                fix: t(`Agregalo con npm install ${name} (o revisá si el nombre está mal escrito).`, `Add it with npm install ${name} (or check whether the name is misspelled).`),
                evidence: clip(l.text),
              }),
            );
          }
        }
      }
      return out;
    },
  };
}
