import { defName, isCode } from '../context.ts';
import { grepWord } from '../git.ts';
import { matchesAny } from '../diff.ts';
import type { FileDiff, Finding } from '../types.ts';
import { clip, ruleFinding } from './common.ts';
import { insideString } from './imports.ts';
import { L, t } from '../i18n.ts';

const MAX_NAMES = 25;
const MAX_FINDINGS = 5;
const COMMENT = /^\s*(\/\/|#|\*|\/\*|<!--)/;

/**
 * Whether a line uses the name as code: a call, an import, a JSX tag, new/extends, member access or
 * an identifier in braces. The same word in a string or in JSX text ("Projects" as a heading) doesn't count.
 */
export function looksLikeUse(text: string, name: string): boolean {
  const n = name.replace(/\$/g, '\\$');
  const patterns = [
    new RegExp(String.raw`(?<![\w$.])${n}\s*\(`),
    new RegExp(String.raw`<${n}[\s/>]`),
    new RegExp(String.raw`\b(import|require|from)\b.*(?<![\w$])${n}(?![\w$])`),
    new RegExp(String.raw`\b(new|extends|instanceof|typeof)\s+${n}(?![\w$])`),
    new RegExp(String.raw`(?<![\w$.])${n}\s*\.\s*[A-Za-z_$]`),
    new RegExp(String.raw`[{,]\s*${n}\s*[,}]`),
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m && !insideString(text, m.index + m[0].indexOf(name))) return true;
  }
  return false;
}

/**
 * An agent that "cleans up" deletes a function, class or export that other code still calls, and
 * nothing complains until the build or the page breaks. This finds definitions removed by the change
 * (and not added back anywhere in it) whose name still appears in the code.
 */
export function removedStillUsed(diffs: FileDiff[], root: string, ignore: string[]): Finding[] {
  const readded = new Set<string>();
  for (const f of diffs) {
    for (const l of f.added) {
      const n = defName(l.text);
      if (n) readded.add(n);
    }
  }
  const removed = new Map<string, { file: string; text: string }>();
  for (const f of diffs) {
    if (f.binary || !isCode(f.path) || matchesAny(f.path, ignore)) continue;
    for (const h of f.hunks) {
      for (const raw of h.lines) {
        if (!raw.startsWith('-') || raw.startsWith('---')) continue;
        const n = defName(raw.slice(1));
        if (n && !readded.has(n) && !removed.has(n)) removed.set(n, { file: f.path, text: raw.slice(1).trim() });
      }
    }
  }

  const out: Finding[] = [];
  for (const [name, where] of [...removed].slice(0, MAX_NAMES)) {
    // Only code counts: the same word in translations, docs or data is text, not a call.
    const hits = grepWord(root, name, 200).filter((h) => isCode(h.file) && !COMMENT.test(h.text) && !matchesAny(h.file, ignore));
    // Still defined somewhere (moved, or another thing with the same name): not this rule's call to make.
    if (hits.some((h) => defName(h.text) === name)) continue;
    const uses = hits.filter((h) => looksLikeUse(h.text, name));
    if (!uses.length) continue;
    const first = uses[0];
    const others = uses.length - 1;
    out.push(
      ruleFinding({
        rule: 'removed-still-used',
        file: first.file,
        line: first.line,
        severity: 'major',
        category: 'bug',
        title: t(`Se borró "${name}" pero todavía se usa`, `"${name}" was removed but is still used`),
        explanation: L(
          `El cambio borra "${name}" en ${where.file} (${clip(where.text)}), pero esta línea lo sigue usando${others ? ` (y ${others} ${others === 1 ? 'lugar más' : 'lugares más'})` : ''}. Cuando corra, va a fallar con "no está definido".`,
          `The change removes "${name}" from ${where.file} (${clip(where.text)}), but this line still uses it${others ? ` (and ${others} more ${others === 1 ? 'place' : 'places'})` : ''}. When it runs it will fail with "is not defined".`,
        ),
        fix: L(
          `Volvé a agregar "${name}", o cambiá los lugares que lo usan (buscalos con: git grep -nw ${name}).`,
          `Add "${name}" back, or update the places that use it (find them with: git grep -nw ${name}).`,
        ),
        evidence: clip(first.text),
      }),
    );
    if (out.length >= MAX_FINDINGS) break;
  }
  return out;
}
