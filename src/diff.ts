import type { FileDiff, Hunk } from './types.ts';

function cleanPath(raw: string): string | null {
  let p = raw.trim();
  if (p === '/dev/null') return null;
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  if (p.startsWith('a/') || p.startsWith('b/')) p = p.slice(2);
  return p;
}

/** Parses `git diff` unified output into files with new-side line numbers. */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let cur: FileDiff | null = null;
  let hunk: Hunk | null = null;
  let newLine = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (line.startsWith('diff --git ')) {
      const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
      cur = {
        path: m ? m[2] : line.slice(11),
        status: 'modified',
        binary: false,
        hunks: [],
        added: [],
        removedCount: 0,
      };
      files.push(cur);
      hunk = null;
      continue;
    }
    if (!cur) continue;

    if (!hunk) {
      if (line.startsWith('new file mode')) cur.status = 'added';
      else if (line.startsWith('deleted file mode')) cur.status = 'deleted';
      else if (line.startsWith('rename from ')) {
        cur.status = 'renamed';
        cur.oldPath = line.slice('rename from '.length);
      } else if (line.startsWith('rename to ')) cur.path = line.slice('rename to '.length);
      else if (line.startsWith('Binary files ')) cur.binary = true;
      else if (line.startsWith('--- ')) {
        const p = cleanPath(line.slice(4));
        if (p && cur.status !== 'renamed') cur.oldPath = p;
      } else if (line.startsWith('+++ ')) {
        const p = cleanPath(line.slice(4));
        if (p) cur.path = p;
      }
    }

    if (line.startsWith('@@')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      newLine = m ? Number(m[1]) : 1;
      hunk = { header: line, newStart: newLine, lines: [] };
      cur.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;

    const tag = line[0];
    if (tag === '+') {
      hunk.lines.push(line);
      cur.added.push({ n: newLine, text: line.slice(1) });
      newLine++;
    } else if (tag === '-') {
      hunk.lines.push(line);
      cur.removedCount++;
    } else if (tag === ' ') {
      hunk.lines.push(line);
      newLine++;
    } else if (line === '') {
      // trailing empty line at end of diff output
    }
    // '\ No newline at end of file' is ignored
  }
  return files;
}

/** Builds a FileDiff for an untracked file: every line is added. */
export function untrackedAsDiff(path: string, content: string): FileDiff {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return {
    path,
    status: 'added',
    binary: false,
    hunks: [{ header: `@@ -0,0 +1,${lines.length} @@`, newStart: 1, lines: lines.map((l) => '+' + l) }],
    added: lines.map((text, i) => ({ n: i + 1, text })),
    removedCount: 0,
  };
}

/** Minimal glob: `**` any depth, `*` within a segment, `?` one char. Patterns without '/' match the basename. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

export function matchesAny(path: string, globs: string[]): boolean {
  const base = path.split('/').pop() ?? path;
  return globs.some((g) => {
    const re = globToRegExp(g);
    return g.includes('/') ? re.test(path) : re.test(base);
  });
}
