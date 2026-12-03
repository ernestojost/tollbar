import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Price } from './config.ts';

/** Anthropic list prices, US$ per million tokens (first-party API, 2026-11). Used only for estimates. */
const ANTHROPIC_PRICES: Array<[RegExp, Price]> = [
  [/^claude-(fable|mythos)-5-2/, { input: 8, output: 40 }],
  [/^claude-(fable|mythos)-5/, { input: 10, output: 50 }],
  [/^claude-opus-5-5/, { input: 4, output: 20 }],
  [/^claude-opus-(5|4-[678])/, { input: 5, output: 25 }],
  [/^claude-sonnet-5/, { input: 2, output: 10 }],
  [/^claude-sonnet-4-6/, { input: 3, output: 15 }],
  [/^claude-haiku-5-5/, { input: 0.1, output: 0.5 }],
  [/^claude-haiku-4-5/, { input: 1, output: 5 }],
];

export function knownPrice(model: string | undefined, override?: Price): Price | undefined {
  if (override) return override;
  if (!model) return undefined;
  return ANTHROPIC_PRICES.find(([re]) => re.test(model))?.[1];
}

export interface UsageCount {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Cache reads bill at ~5-10% of input and writes at ~125%; this rounds to a conservative estimate. */
export function estimateCost(price: Price, u: UsageCount): number {
  return (
    (u.input * price.input + (u.cacheRead ?? 0) * price.input * 0.1 + (u.cacheWrite ?? 0) * price.input * 1.25 + u.output * price.output) /
    1_000_000
  );
}

function storePath(): string {
  return process.env.TOLLBAR_USAGE_FILE ?? join(homedir(), '.tollbar', 'usage.json');
}

function month(): string {
  return new Date().toISOString().slice(0, 7);
}

type Store = Record<string, { usd: number; reviews: number }>;

function load(): Store {
  try {
    return JSON.parse(readFileSync(storePath(), 'utf8')) as Store;
  } catch {
    return {};
  }
}

export function spentThisMonth(): number {
  return load()[month()]?.usd ?? 0;
}

export function recordSpend(usd: number): number {
  const store = load();
  const m = month();
  const cur = store[m] ?? { usd: 0, reviews: 0 };
  cur.usd += usd;
  cur.reviews += 1;
  store[m] = cur;
  try {
    mkdirSync(dirname(storePath()), { recursive: true });
    writeFileSync(storePath(), JSON.stringify(store, null, 2), 'utf8');
  } catch {
    // not being able to persist usage must never break a review
  }
  return cur.usd;
}
