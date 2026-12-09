# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primary: developers who build with AI coding agents (Claude Code, Cursor, Lovable, Codex) and push straight to main or deploy without pull requests. Many are "vibe coders" who can't comfortably read a diff and don't know whether what the agent wrote is safe. Their moment: the agent just said "done" and they are about to ship.

Secondary (confirmed earlier, not the landing's first target): freelancers and small agencies maintaining many WordPress/PHP client sites, deploying over SSH.

## Product Purpose

tollbar reviews code before it ships. It runs deterministic rules first (instant, no AI), then the AI the user already has, then a skeptical pass that tries to refute each AI finding. It explains every finding in plain language and hands back a ready-to-paste prompt for the coding agent. Success for a visitor: install it and run `tollbar review` on their own repo within about 30 seconds.

## Positioning

- Works without pull requests: reviews "everything since the last deploy" and can block the deploy.
- Bring your own AI: Claude Code subscription, any API key, or a local model. tollbar has no server and resells nothing; AI costs go to the user's own account.
- Free and MIT, no account.
- Built for code an AI wrote: catches invented npm packages, code the agent cut short, tests that assert nothing, and closes the loop with a Claude Code hook so the agent can't say "done" with serious problems.
- Plain-language output aimed at people who don't read diffs, plus a prompt for their agent.

## Operating Context

Terminal (`npm install -g @ernestojost/tollbar`, `tollbar review`), GitHub Actions (inline PR comments with one-click suggestions, single summary comment, threads resolve themselves), Claude Code Stop hook, deploy scripts (`--since-deploy --gate major`), SSH drift check against the server, Telegram alerts. Learnings from false alarms live in a versioned `.tollbar/learnings.md`.

## Capabilities and Constraints

- Node.js 20+ and git. Published on npm as `@ernestojost/tollbar` (the name `tollbar` was refused as too close to `rollbar`); the command is still `tollbar`, repo `github.com/ernestojost/tollbar`, landing on GitHub Pages from `docs/`.
- Output language follows the system locale (Spanish or English), overridable with `language: es|en`.
- The landing must be a static, self-contained page (GitHub Pages): no trackers, no external fonts or CDNs.
- Landing default language is always English, with a Spanish toggle.

## Brand Commitments

Name: tollbar (a toll barrier: code passes or it doesn't). Voice: direct, calm, plain words, a bit of personality; never hype.

## Evidence on Hand

- Real product output formats: `src/report.ts` (terminal and markdown), `src/github.ts` (PR comments).
- Real rule catalog: `src/rules/*.ts`.
- Measured (small, honest) results: on one real repo, `tollbar eval` caught 2 of 8 historical bug fixes; most misses were visual/content fixes no review can see.
- Benchmark (2026-12-09, docs/benchmark.md): 33 small changes with planted bugs, Sonnet, 3 runs. 0.3.21 caught 36 of 36 bugs that need a called function's code (0.3.17: 11-12), 6 false alarms in 36 clean reviews, none blocking (0.3.17: 6-8 blocking). Planted by us: never present it as real-world accuracy.
- None of: testimonials, user counts, stars, company logos. Do not fabricate any.

## Product Principles

1. Prove it, don't claim it: show real output, never invented numbers.
2. Rules first, AI second: the cheap, certain layer always runs.
3. Silence over noise: fewer, verified findings beat long lists.
4. The person decides: false alarms are marked by the human, not the agent.
5. Your code, your AI, your machine.

## Accessibility & Inclusion

Readable by non-experts: explain outcomes, not jargon. Semantic HTML, keyboard focus, contrast, reduced motion respected.
