# Changelog

What changed in each version of tollbar, newest first. The npm package is [`@ernestojost/tollbar`](https://www.npmjs.com/package/@ernestojost/tollbar); every release also has a `vX.Y.Z` tag, and the GitHub Action follows the moving `v0` tag. Dates are the day the version reached npm (UTC).

## 0.3.25 — 2026-12-11

- **Each session reviews its own work.** The Claude Code hook now reviews only the files that session changed. It reads Claude Code's session file on your disk for the tool names, file paths and times (never the conversation, and nothing is sent). Two sessions in the same repo, or in a folder full of repos, each get their own review. `stop_scope: all` (or `TOLLBAR_STOP_SCOPE=all`) reviews every change, as before.
- **One review per stop.** When the hook is installed twice (in settings and through the plugin), only one of them reviews.
- **Codex and Cursor hooks.** `tollbar hook install --codex` and `--cursor` add tollbar to `.codex/hooks.json` or `.cursor/hooks.json` (`--global` for every project). When the agent says it's done, tollbar reviews the changes and hands back what's serious, at most once per task.
- **`tollbar status` warns about old or duplicate installs** of tollbar on your PATH, and lists the Codex and Cursor hooks.
- **The plugin uses the newest tollbar it finds**, and names the version and path when it asks you to update.

## 0.3.24 — 2026-12-11

Docs and package only: tollbar itself works the same as 0.3.23.

- A shorter README, which is also the npm page. Reference details moved to the guide, with a link from each section.
- The plugin's README says what it runs and what leaves your machine.
- The GitHub Action is named "tollbar code review", so it can be listed on the GitHub Marketplace. Workflows keep using `ernestojost/tollbar@v0`.
- More npm keywords, so tollbar shows up in searches for Claude Code, pre-commit and AI code review.

## 0.3.23 — 2026-12-11

Docs only: tollbar itself works the same as 0.3.22.

- Removed the docs/blind-spots.md page and its links from the README (the npm page), the guide and the website.

## 0.3.22 — 2026-12-10

Docs and package only: tollbar itself works the same as 0.3.21.

- The README, which is also the npm page, now shows tollbar with images: the demo run, how a review works, one finding in full, where it runs, and `--dry-run`. Every terminal image is real output.
- CHANGELOG.md ships in the npm package.

## 0.3.21 — 2026-12-09

Includes 0.3.20, which never reached npm on its own.

- **Security:** `.env` files, private keys and credentials, database dumps and backups, and logs are no longer sent to the AI. The rules still check them, and `--dry-run` lists them under "Never sent".
- **Security:** secret masking now covers the whole body of a private key (before, only the `BEGIN … PRIVATE KEY` line was masked, although [docs/security.md](docs/security.md) said otherwise), `NAME=value` settings whose name says they are secret (`DB_PASSWORD=…`, quoted or not), and PHP `define()` of passwords, keys and salts.
- The second check now also sees the functions of the same file that the flagged code calls. Before, it could drop a real finding because "the definition isn't shown".
- Calls written with a spread (`...build(x)`) now get their definitions sent too: they were mistaken for methods of another object.
- [Benchmark](docs/benchmark.md): the same catches as 0.3.19 (30 of 30, 36 of 36, 6 of 6), 6 false alarms in 36 clean reviews, none blocking.

## 0.3.20 — not on npm

Released inside 0.3.21.

## 0.3.19 — 2026-12-09

- Fewer false alarms: two requests arriving at the same moment, or steps that can fail halfway (a call to another service, then a database write), are now minor unless the code shows someone getting money or access they shouldn't. The reviewer no longer judges text content (copy, prices, hours, quotes).
- Benchmark: 5 false alarms in 36 clean reviews, 1 blocking (0.3.18: 8, 5 blocking), every planted bug still found.

## 0.3.18 — 2026-12-09

- The reviewer gets the code of the functions the new lines call (`<definitions>`: one `git grep` per review, up to 6 per file, secrets masked).
- The second check gets the whole function around each finding, with the added lines marked, plus the same definitions and usages the reviewer saw. Every finding is checked now, in groups of 15; before, findings past the 15th went through unchecked.
- An error that a function throws is no longer a finding by itself; a failure result nobody checks is.
- New [benchmark](docs/benchmark.md): 33 small changes with bugs we planted ourselves, reproducible with `npm run bench` in a clone. Bugs that need a called function's code: 36 of 36 (0.3.17: 11 and 12).

## 0.3.17 — 2026-12-09

- Claude Code plugin. `claude plugin marketplace add ernestojost/tollbar`, then `claude plugin install tollbar@tollbar`, turns on the Stop and SessionStart hooks for every repo without writing into any of them. Rules only by default; the plugin's `ai` option adds the AI. It needs the tollbar CLI installed.
- `/tollbar:review` skill for an on-demand review.
- `tollbar status` shows the plugin. Where a folder already has tollbar's own hook, the plugin steps aside, so nothing runs twice.

## 0.3.16 — 2026-12-08

- Asked vs. changed. With an AI, tollbar puts the request next to the change and flags `not-done` (major, blocks: something clearly asked for that the change doesn't do) and `unrequested` (minor, shown only to you: a change nobody asked for).
- The request comes from the Claude Code conversation (Stop hook with `--ai`) or from `--task` / `--task-file`. `request_check: auto | true | false`; `auto` sends the conversation only to Claude Code or a local Ollama.

## 0.3.15 — 2026-12-08

- husky, lefthook and the pre-commit framework. `.pre-commit-hooks.yaml` has two hooks, `tollbar` and `tollbar-pre-push`. `tollbar hook install` and `tollbar setup` notice the hook manager and print the snippet for its config; `tollbar status` shows hooks that run through it.
- The pre-push hook reads pre-commit's refs, and when no refs arrive it reviews the branch against the one it forks from instead of passing silently.
- Every release gets a `vX.Y.Z` tag, for pre-commit's `rev`.

## 0.3.14 — 2026-12-08

- `tollbar review --format sarif` writes SARIF 2.1.0 for GitHub code scanning; `tollbar github --sarif <file>` (Action input `sarif-file`) too. With SARIF on, pull requests are reviewed in full on every push, because code scanning closes any alert missing from the latest upload.

## 0.3.13 — 2026-12-08

- With only `ANTHROPIC_API_KEY` set, the default model is now `claude-sonnet-5-5` (it was `claude-opus-5-5` with effort high, several times the cost). A model you set yourself is kept.

## 0.3.12 — 2026-12-08

- Everything sent to the AI (instructions, tags, the JSON format) is in English. Findings still come back in your language. The quality was measured the same before switching. Cached answers from earlier versions no longer match, so each file is reviewed once more.

## 0.3.11 — 2026-12-08

- `tollbar hook install --agents` adds a marked block to AGENTS.md asking Codex, Cursor and other agents to run `tollbar review --gate major` before they say a task is done. `--local` keeps it out of git; uninstall removes only the block. Also offered in `tollbar setup`.
- `tollbar review --since <commit>`: every commit after it, plus uncommitted work.
- `js-inner-html` no longer flags values that go through an escaping or sanitizing call.

## 0.3.10 — 2026-12-08

- `tollbar review --staged` reviews only what the next commit records.
- `tollbar hook install --pre-commit`: rules only. It stops the commit on critical problems (keys, `.env`, SQL injection, packages that don't exist), lists anything else and lets the commit through.

## 0.3.9 — 2026-12-08

- `tollbar demo` builds a small shop with 13 planted problems (9 for the rules, 4 logic bugs only an AI sees), reviews it with your own settings and AI, and scores the result. `--no-ai`, `--keep`, `--format json`.

## 0.3.8 — 2026-12-08

- The same review isn't paid twice: AI answers are cached per file in `.git/tollbar/cache` for 14 days, signed with a per-machine secret. `--no-cache` or `cache: false` turns it off.
- Large changes go to the AI a few parts at a time (`ai.concurrency`: 3, or 1 for Ollama).
- The Claude Code Stop hook reviews the whole session's work, including what the agent committed (new SessionStart hook), and hands each problem back to the agent once per session.

## 0.3.7 — 2026-12-07

- New rule `removed-still-used` (major): a function, class or export the change deleted that other code still uses.

## 0.3.6 — 2026-12-07

Includes 0.3.5, which never reached npm on its own.

- `tollbar review --dry-run` shows where the code would go, which files, roughly how many tokens, what it would cost, and how many secrets get masked. Nothing is sent. `--dump <file>` writes the exact text.
- [docs/security.md](docs/security.md), for a company security review.
- 13 rules for the stack people ship with AI: `public-env-secret`, `supabase-service-role-client`, `supabase-table-without-rls`, `firebase-rules-open`, `react-dangerous-html`, `js-sql-injection`, `py-sql-injection`, `cors-any-origin-with-credentials`, `insecure-random-secret`, `jwt-secret-in-code`, `py-shell-injection`, `py-unsafe-deserialize`, `py-debug-on`.

## 0.3.5 — not on npm

Released inside 0.3.6.

## 0.3.4 — 2026-12-03

- No more false "missing package" alarms in real projects. tollbar now understands tsconfig/jsconfig `paths` and `baseUrl`, monorepo workspaces and root dependencies, and private registries in `.npmrc` (those package names are never looked up on public npm). An import written inside a string is not an import.
- Without the registry check, `undeclared-import` is minor.

## 0.3.3 — 2026-12-03

- **Security:** a repo's `.tollbar.yml` that you haven't trusted can no longer switch to another built-in provider. Before, it could send the code to OpenAI when `OPENAI_API_KEY` was set.
- The [full guide](https://ernestojost.github.io/tollbar/guide.html).
- GitHub: rule comments are recognized in English too, so a changed line no longer gets a duplicate comment.

## 0.3.2 — 2026-12-03

- Honest verdict. "Rules only" when no AI reviewed the change, "NO AI" (yellow) when the AI failed or the monthly cap was reached, and skipped files are listed. `--require-ai` or `require_ai: true` exits 4 when the AI didn't review everything.

## 0.3.1 — 2026-12-03

Includes 0.3.0, which never reached npm on its own.

- `tollbar setup` asks three questions (where it runs, which AI, when to review) with personal, work and ci profiles.
- `tollbar status` shows the effective setup; `tollbar hook uninstall` removes only tollbar's own hooks.
- tollbar's output is English only; the system language no longer changes it.

## 0.3.0 — not on npm

Released inside 0.3.1.

## 0.2.1 — 2026-12-03

- **Security:** a cloned repo's `.tollbar.yml` can no longer set the AI command, URL or key variable, nor the `cli` and `openai-compatible` providers, until you run `tollbar trust`, which pins the file's sha256. A repo also can't turn the registry check back on, and rules and learnings files must stay inside the repo.
- Windows: Claude Code installed with npm now works. tollbar used to fall back to rules only without saying so.

## 0.2.0 — 2026-12-03

- `tollbar init --global`: personal settings in `~/.tollbar/config.yml`, with nothing added to the repo.
- `tollbar hook install --git`: a pre-push hook that stops the push on serious problems.
- claude-cli keeps company setups working: the account settings in `~/.claude/settings.json` go along through a private temporary file.

## 0.1.0 — 2026-12-03

First release. Rules first, then the AI you already have (Claude Code, any API, or a local model), then a second check that tries to refute each AI finding. CLI, GitHub Action, Claude Code Stop hook, learnings from false alarms, a server drift check, and `tollbar eval` on the repo's own fix commits.
