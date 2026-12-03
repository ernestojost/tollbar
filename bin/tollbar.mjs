#!/usr/bin/env node
// Installed from npm: run the compiled JS. From a git checkout (npm link, GitHub Action): run the
// TypeScript sources directly (Node 22.18+ strips types natively).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const fromSource = !here.includes('node_modules') && existsSync(new URL('../src/cli.ts', import.meta.url));
await import(fromSource ? '../src/cli.ts' : '../dist/cli.js');
