<h1 align="center">
  <img src="https://ernestojost.github.io/tollbar/readme-banner.png" width="872" alt="tollbar: code review before you ship. Rules first, the AI you already have, and a skeptical second check.">
</h1>

<p align="center">
  <b>Code review before you ship, for people who ship without pull requests.</b><br>
  Built for the moment your coding agent says "done". Free, MIT, and it runs with the AI you already have.
</p>

<p align="center">
  <a href="https://ernestojost.github.io/tollbar/">Website</a> ·
  <a href="https://ernestojost.github.io/tollbar/guide.html">Full guide</a> ·
  <a href="https://github.com/ernestojost/tollbar/blob/main/docs/caught.md">Real bugs it caught</a> ·
  <a href="https://github.com/ernestojost/tollbar/blob/main/CHANGELOG.md">Changelog</a>
  <br><br>
  <a href="https://github.com/ernestojost/tollbar/actions/workflows/ci.yml"><img src="https://github.com/ernestojost/tollbar/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
</p>

## Try it in a minute

```bash
npx @ernestojost/tollbar demo
```

A sample shop with 13 planted bugs, in a temporary folder. Your repos aren't touched.

![Animated recording of tollbar demo: 13 of 13 planted problems caught, 9 by rules in 0.9 s and 4 by the AI in 14 s](https://ernestojost.github.io/tollbar/demo.gif)

Real output, nothing edited (the recording only speeds up the wait for the AI). The rules catch 9 in about a second. The other 4 are logic bugs, so they need an AI: here, Claude Code with Sonnet. Without one, the demo lists them as "needs AI". We planted these bugs ourselves. `tollbar eval` measures tollbar on bugs you already fixed in your own repo.

## How it works

![How a review works: fixed rules stamp what is certain with no AI, your own AI reads the logic, and a skeptical second pass drops what it can't defend](https://ernestojost.github.io/tollbar/readme-how.png)

- **Rules first.** Deterministic rules run instantly, with no AI. They catch:
  - Leaked keys and committed `.env` files, and secrets in browser-public variables (`NEXT_PUBLIC_`, `VITE_`).
  - Supabase tables without row level security, the `service_role` key in browser code, Firebase rules open to anyone.
  - SQL injection and XSS in JS/TS, Python and PHP/WordPress, plus CSRF in WordPress.
  - npm packages that don't exist.
  - A function or export the change deletes while other code still calls it.
  - Code the AI cut short, like a "rest of the code" comment left where code used to be.
  - Tests that assert nothing.
- **Then your AI reads the logic:** your Claude Code, any API, or a local model. AI costs go to your own account.
- **Then a skeptic.** A second pass tries to refute each AI finding, so fewer false alarms reach you.
- **Free, no server.** It runs on your machine or in your GitHub Actions.

## What you get

Every finding says what can go wrong in plain words and how to fix it. The report ends with a prompt you paste into your coding agent.

![Real tollbar review of one file: a SQL injection found by a rule and an access bug found by the AI, each explained in plain words with a fix, then a prompt ready to paste into a coding agent](https://ernestojost.github.io/tollbar/readme-finding.png)

One file from the demo project, reviewed for real.

## Install

```bash
npm install -g @ernestojost/tollbar   # Node.js 20+ and git
tollbar setup               # 3 questions: where you'll use it, which AI, when to review
tollbar review              # in any repo
```

`tollbar setup` writes your personal settings (`~/.tollbar/config.yml`) and installs the hooks you pick in the current repo. Run it again any time to change something: your current answers are the defaults. `tollbar status` shows what applies in the repo you're in. To set it up with no questions (agents, scripts), see [the guide](https://ernestojost.github.io/tollbar/guide.html#without-questions-scripts-and-coding-agents).

For the AI, have one of these:
- **Claude Code installed and logged in (`claude`):** tollbar picks it up with no config.
- **An API key** for one of the providers below.
- **Any AI CLI** that reads a prompt on stdin.

Without any of them, tollbar runs rules only.

**Or let your coding agent set it up.** Paste this into Claude Code:

> Install and set up tollbar on this machine following https://ernestojost.github.io/tollbar/setup.md and turn it on in this repo.

The agent follows [docs/setup.md](https://github.com/ernestojost/tollbar/blob/main/docs/setup.md). It keeps everything local and asks before touching a repo.

## Where it runs

![Where tollbar runs: on every commit, when your coding agent says it is done, before a push, before a deploy, and on GitHub pull requests](https://ernestojost.github.io/tollbar/readme-gates.png)

No pull request needed. tollbar can stop a commit, hand problems back to your agent before it says "done", block a push, or gate a deploy on everything since the last one. The sections below explain each gate.

## Usage

```bash
tollbar demo                                 # a sample project with 13 planted bugs (--no-ai, --keep)
tollbar status                               # settings, AI, hooks and deploy mark for this repo
tollbar review                               # uncommitted changes, or the last commit
tollbar review --since-deploy --gate major   # everything since the last deploy; exit 2 if serious
tollbar mark-deploy                          # after deploying
tollbar review --base main                   # a branch against main
tollbar review --no-ai                       # rules only, instant
```

More ranges (`--staged`, `--since`, `--all`) and options (`--task`, `--format sarif`) are in the guide: [what to review](https://ernestojost.github.io/tollbar/guide.html#what-to-review) and [other options](https://ernestojost.github.io/tollbar/guide.html#other-options).

As a deploy gate:

```bash
tollbar review --since-deploy --gate major || { echo "Deploy blocked"; exit 1; }
./deploy.sh && tollbar mark-deploy
```

The verdict says what was actually reviewed. If the AI is off, fails or hits the monthly cap, you get `Rules only` or `NO AI` instead of a plain `OK`. Add `--require-ai` (or `require_ai: true`) to exit with code 4 in that case, so a gate never passes on rules alone by accident.

## With Claude Code: no "done" with bugs

```bash
tollbar hook install          # in a repo, or in a folder that holds many repos
tollbar hook install --ai     # also review the logic (15-40 s each time)
tollbar hook uninstall        # take it out again (other hooks stay as they were)
```

When the agent finishes a task, tollbar reviews that session's work, including what the agent already committed. Only that session's files: two sessions in the same repo each get their own review. If something is serious, it hands it back so the agent fixes it before stopping. If not, you won't notice: rules only takes under 2 s. It blocks at most once per task, and you decide on false alarms, not the agent. [How the hook behaves](https://ernestojost.github.io/tollbar/guide.html#claude-code-stop-hook).

**With `--ai`, it also compares what you asked with what changed.** What you asked for and didn't get goes back to the agent. Changes nobody asked for are shown to you, not to the agent. Outside the hook, pass the request yourself: `tollbar review --since <commit> --task "what you asked"`. [How it works and what is sent](https://ernestojost.github.io/tollbar/guide.html#what-you-asked-vs-what-changed).

**Every repo at once: the plugin.** Instead of installing the hook repo by repo, install tollbar's Claude Code plugin once:

```bash
npm install -g @ernestojost/tollbar           # the plugin runs this CLI
claude plugin marketplace add ernestojost/tollbar
claude plugin install tollbar@tollbar
```

It's rules only by default. [Guide: the plugin](https://ernestojost.github.io/tollbar/guide.html#claude-code-plugin) covers the AI option, `/tollbar:review` and repos that have their own hook.

## Codex, Cursor and other agents

```bash
tollbar hook install --codex       # Codex's Stop hook (add --global for every project)
tollbar hook install --cursor      # Cursor's stop hook (add --global for every project)
tollbar hook install --agents      # adds a short block to AGENTS.md
```

Codex and Cursor get the same hook as Claude Code: when the agent says it's done, tollbar reviews the changes and hands back what's serious, at most once per task. Codex asks you to trust a new hook in `/hooks` first.

Other agents that read `AGENTS.md` (Copilot, Gemini CLI and others) then run `tollbar review --gate major` before they say a task is done, and fix what's serious. That one is an instruction the agent follows, not a hook. The git hooks still apply to everyone. [Options](https://ernestojost.github.io/tollbar/guide.html#codex-cursor-and-other-agents-agentsmd).

## At work: local only, with your company's Claude

If your company's GitHub can't be connected to outside tools, tollbar still works. It runs on your machine, against your local clone, and never talks to GitHub.

```bash
tollbar setup                      # answer "On my work machine"
tollbar status                     # check what got installed
tollbar review --base origin/main  # what your branch adds, like a PR review
```

The work profile adds nothing to the repo. With `provider: claude-cli`, tollbar uses your Claude Code with whatever account it is logged into, including a company account. [What the work profile sets, and how to take it out](https://ernestojost.github.io/tollbar/guide.html#at-work-local-only-and-letting-an-agent-set-it-up).

## On GitHub

Copy [examples/github-workflow.yml](https://github.com/ernestojost/tollbar/blob/main/examples/github-workflow.yml) to `.github/workflows/tollbar.yml` and add your AI secret.

**On a PR:**
- Inline comments on each problem line, with one-click suggestions when the AI knows the exact fix.
- A single summary comment, updated on every push.
- Incremental: each push, the AI only looks at what changed.
- No repeated comments, and threads close themselves once fixed.

**On a push without a PR:** a commit comment.

**Always, even without write permission:** annotations on the diff and a job summary.

With `gate: major`, the job fails when something is serious. Make it a required check to block merges.

**GitHub code scanning (optional):** findings can also go to the repo's Security tab, as a SARIF file. [How to turn it on](https://ernestojost.github.io/tollbar/guide.html#github-code-scanning-sarif).

**Security:**
- tollbar refuses to run on `pull_request_target`.
- Fork PRs get no secrets, so they're reviewed with rules only.
- Diff content is treated as data, never as instructions to the AI.

## Choose your AI (`.tollbar.yml`)

| `provider` | Uses | You set |
|---|---|---|
| `claude-cli` | Your Claude Code, with your subscription or API key | `model: sonnet` (or `haiku` / `opus`) |
| `cli` | Any command that reads the prompt on stdin | `command: "gemini -p"`, `"codex exec"`, `"ollama run qwen2.5-coder"` |
| `anthropic` | Anthropic API (official SDK) | `ANTHROPIC_API_KEY`; default `claude-sonnet-5-5` |
| `openai` | OpenAI API | `OPENAI_API_KEY` and `model` |
| `openrouter` | OpenRouter (hundreds of models) | `OPENROUTER_API_KEY` and `model` |
| `gemini` | Google API | `GEMINI_API_KEY` and `model` |
| `ollama` | Local model, free | `model`, with `ollama serve` running |
| `openai-compatible` | DeepSeek, Groq, any OpenAI-compatible API | `base_url`, `api_key_env` and `model` |
| `none` | Rules only | |

```yaml
ai:
  provider: anthropic
  model: claude-sonnet-5-5   # the default; claude-opus-5-5 reviews best (twice the price); claude-haiku-5-5 is the cheapest
budget_usd_month: 5          # monthly cap; once reached, reviews run with rules only
```

**Cost:** each review shows what it cost and what you've spent this month. The same change is never paid for twice: the AI's answer for each file is kept for 14 days, so the hooks and the deploy gate only send what changed. [What it costs](https://ernestojost.github.io/tollbar/guide.html#what-it-costs).

**Privacy:**
- Your code only goes to the AI you chose.
- Secrets it detects are masked before sending. `.env` files and private keys are never sent.
- `tollbar review --dry-run` shows what would be sent and where, and sends nothing. Add `--dump file` for the exact text.
- More in [Privacy and security](https://ernestojost.github.io/tollbar/guide.html#privacy-and-security). For a company security review: [docs/security.md](https://github.com/ernestojost/tollbar/blob/main/docs/security.md).

![Real output of tollbar review --dry-run: which files would go to the AI and to which account, the .env file that is never sent, and 2 secrets masked before sending. Nothing was sent.](https://ernestojost.github.io/tollbar/readme-dryrun.png)

## False alarms: tollbar learns

```bash
tollbar ignore 2 --reason "on purpose: the id is validated upstream"
tollbar ignore 3 --rule --path "tools/**" --reason "internal scripts"
```

Learnings go to `.tollbar/learnings.md`, a normal file in your repo that you can read, edit, revert and commit. Anything recorded there isn't flagged again. With `learnings: local` (the work profile), they stay in that clone's `.git` folder instead.

On GitHub, reply "false positive" (or "ignorar", "falso positivo") to a tollbar comment:
- tollbar commits the learning to the PR branch, answers and resolves the thread.
- Only replies from people with write access count.

## Does it help? Measure it

```bash
tollbar stats              # of what it flagged: how much got fixed, how much was a false alarm
tollbar eval --limit 10    # would tollbar have caught the bugs you already fixed?
```

`eval` uses your own "fix" commits:
1. `git blame` finds the commit that introduced the bug.
2. tollbar reviews that commit as if it were new.
3. It checks whether those lines were flagged.

Real bugs tollbar caught, with what it printed at the time: [Caught for real](https://github.com/ernestojost/tollbar/blob/main/docs/caught.md).

A [benchmark](https://github.com/ernestojost/tollbar/blob/main/docs/benchmark.md) of 33 small changes with bugs we planted ourselves, reviewed 3 times each with Sonnet: 0.3.21 caught 36 of 36 bugs that need the code of a function the change calls ([details](https://ernestojost.github.io/tollbar/guide.html#the-benchmark)). The benchmark lives in the repo, not in the npm package: clone it and run `npm run bench`.

## More

- **Project rules:** the AI reads and follows `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.github/copilot-instructions.md` and `.tollbar/rules.md`.
- **husky, lefthook or pre-commit:** tollbar notices the hook manager and prints what to add to its config (`tollbar hook pre-commit` / `tollbar hook pre-push`). [Details](https://ernestojost.github.io/tollbar/guide.html#husky-lefthook-and-pre-commit).
- **Server vs git:** `tollbar drift` compares your server with the last deploy over SSH and lists hand-edited, missing and unknown files. [Details](https://ernestojost.github.io/tollbar/guide.html#tollbar-drift-does-the-server-match-git).
- **Telegram alerts:** `--notify` sends the result to a Telegram chat. [Details](https://ernestojost.github.io/tollbar/guide.html#telegram-alerts).
- The [full guide](https://ernestojost.github.io/tollbar/guide.html) covers every command and setting, with real examples.

## Development

```bash
npm install && npm run typecheck && npm test
TOLLBAR_DEBUG=debug.txt tollbar review    # saves AI prompts and responses
```

MIT license.
