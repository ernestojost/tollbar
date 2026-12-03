import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeImportsRule } from '../src/rules/imports.ts';
import { parseJsonc, parseNpmrc } from '../src/rules/project.ts';
import type { FileDiff, Finding } from '../src/types.ts';

function project(files: Record<string, string>) {
  const parent = mkdtempSync(join(tmpdir(), 'tollbar-i-'));
  const dir = join(parent, 'r');
  mkdirSync(dir);
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q');
  sh('add', '.');
  const ctx = (checkRegistry: boolean) => ({
    root: dir,
    readFile: (p: string) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), 'utf8') : null),
    checkRegistry,
  });
  return { dir, ctx, done: () => rmSync(parent, { recursive: true, force: true }) };
}

function change(path: string, ...lines: string[]): FileDiff {
  return { path, status: 'modified', binary: false, hunks: [], added: lines.map((text, i) => ({ n: i + 1, text })), removedCount: 0 };
}

async function findings(p: ReturnType<typeof project>, file: FileDiff, checkRegistry = false): Promise<Finding[]> {
  return (await makeImportsRule().check(file, p.ctx(checkRegistry))) as Finding[];
}

test('tsconfig paths and baseUrl are local code, not missing packages', async () => {
  const p = project({
    'package.json': '{"name":"app","dependencies":{"react":"19"}}',
    'tsconfig.json': '{\n  // aliases\n  "compilerOptions": {\n    "baseUrl": "src",\n    "paths": { "components/*": ["components/*"], "@app": ["app.ts"], },\n  },\n}\n',
    'src/utils/format.ts': 'export const f = 1;\n',
    'src/components/Button.tsx': 'export default 1;\n',
  });
  try {
    const f = await findings(p, change('src/page.tsx', "import Button from 'components/Button';", "import { f } from 'utils/format';", "import app from '@app';", "import React from 'react';"));
    assert.deepEqual(f, []);
  } finally {
    p.done();
  }
});

test('monorepo: root dependencies and sibling workspace packages count as declared', async () => {
  const p = project({
    'package.json': '{"name":"root","private":true,"workspaces":["packages/*"],"devDependencies":{"zod":"3"}}',
    'packages/app/package.json': '{"name":"@acme/app","dependencies":{}}',
    'packages/ui/package.json': '{"name":"@acme/ui"}',
  });
  try {
    const f = await findings(p, change('packages/app/src/a.ts', "import { z } from 'zod';", "import { Button } from '@acme/ui';"));
    assert.deepEqual(f, []);
  } finally {
    p.done();
  }
});

test('a really undeclared package without the registry check is minor (it informs, never blocks)', async () => {
  const p = project({ 'package.json': '{"name":"app","dependencies":{}}' });
  try {
    const [offline] = await findings(p, change('src/a.js', "const x = require('left-pad');"), false);
    assert.equal(offline.rule, 'undeclared-import');
    assert.equal(offline.severity, 'minor');
  } finally {
    p.done();
  }
});

test('packages from a private registry are never looked up on public npm', async () => {
  const p = project({ 'package.json': '{"name":"app","dependencies":{}}', '.npmrc': '@acme:registry=https://npm.acme.local/\n' });
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  try {
    const [f] = await findings(p, change('src/a.ts', "import { secret } from '@acme/internal-billing';"), true);
    assert.deepEqual(asked, [], 'the internal name never left the machine');
    assert.equal(f.rule, 'undeclared-import');
    assert.equal(f.severity, 'minor');
  } finally {
    globalThis.fetch = realFetch;
    p.done();
  }
});

test('jsonc and npmrc parsing', () => {
  assert.deepEqual(parseJsonc('{ "a": "http://x//y", /* c */ "b": [1, 2,], // end\n }'), { a: 'http://x//y', b: [1, 2] });
  assert.deepEqual(parseNpmrc('registry=https://registry.npmjs.org/\n@acme:registry=https://npm.acme.local\n//npm.acme.local/:_authToken=${TOKEN}\n'), { privateScopes: ['@acme'], customRegistry: false });
  assert.equal(parseNpmrc('registry=https://artifactory.acme.local/api/npm/\n').customRegistry, true);
});

test('imports written inside a string are not imports', async () => {
  const p = project({ 'package.json': '{"name":"app","dependencies":{}}' });
  try {
    const f = await findings(p, change('test/a.test.ts', `const code = "import x from 'not-declared';";`, "const t = `require('nope')`; // a fixture", "import real from 'really-missing'; // and this one counts"), false);
    assert.deepEqual(f.map((x) => x.evidence?.includes('really-missing')), [true]);
  } finally {
    p.done();
  }
});
