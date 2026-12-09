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
  <a href="https://github.com/ernestojost/tollbar/blob/main/docs/blind-spots.md">What it doesn't see</a> ·
  <a href="https://github.com/ernestojost/tollbar/blob/main/CHANGELOG.md">Changelog</a>
  <br><br>
  <a href="https://github.com/ernestojost/tollbar/actions/workflows/ci.yml"><img src="https://github.com/ernestojost/tollbar/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
</p>

## Try it in a minute

```bash
npx @ernestojost/tollbar demo
```

A sample shop with 13 planted bugs, in a temporary folder. Your repos aren't touched.

![Real output of tollbar demo: 13 of 13 planted problems caught, 9 by rules in 0.9 s and 4 by the AI in 14 s](https://ernestojost.github.io/tollbar/demo.png)

Real output, nothing edited. The rules catch 9 in about a second. The other 4 are logic bugs, so they need an AI: here, Claude Code with Sonnet. Without one, the demo lists them as "needs AI". We planted these bugs ourselves; `tollbar eval` measures tollbar on bugs you already fixed in your own repo.

## How it works

![How a review works: fixed rules stamp what is certain with no AI, your own AI reads the logic, and a skeptical second pass drops what it can't defend](https://ernestojost.github.io/tollbar/readme-how.png)

- **Rules first.** Deterministic rules run instantly, with no AI. They catch:
  - leaked keys and committed `.env` files, and secrets in browser-public variables (`NEXT_PUBLIC_`, `VITE_`);
  - Supabase tables without row level security, the `service_role` key in browser code, Firebase rules open to anyone;
  - SQL injection and XSS in JS/TS, Python and PHP/WordPress, plus CSRF in WordPress;
  - npm packages that don't exist;
  - a function or export the change deletes while other code still calls it;
  - code the AI cut short (`// ... rest of the code`);
  - tests that assert nothing.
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

`tollbar setup` writes your personal settings (`~/.tollbar/config.yml`) and installs the hooks you pick in the current repo. Run it again any time to change something: your current answers are the defaults. `tollbar status` shows what applies in the repo you're in.

For the AI, have one of these:
- **Claude Code installed and logged in (`claude`):** tollbar picks it up with no config.
- **An API key** for one of the providers below.
- **Any AI CLI** that reads a prompt on stdin.

Without any of them, tollbar runs rules only.

**Or let your coding agent set it up.** Paste this into Claude Code:

> Install and set up tollbar on this machine following https://ernestojost.github.io/tollbar/setup.md and turn it on in this repo.

The agent follows [docs/setup.md](docs/setup.md). It keeps everything local and asks before touching a repo.

Without questions (agents, scripts): `tollbar setup --yes --profile work --ai claude-cli --hooks pre-push:ai,claude-stop:rules`. Add `--print` to see the plan without writing anything; `tollbar setup --help` lists every option. API keys never go in the settings file, only the name of the variable that holds them.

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
tollbar review --all                         # the whole project (inherited site, first day)
tollbar review --no-ai                       # rules only, instant
tollbar review --staged                      # only what's staged for the next commit
tollbar review --since <commit>              # everything after <commit>, committed or not
tollbar review --since <commit> --task "what you asked"   # also: asked and not done, changed without asking
tollbar review --format sarif > tollbar.sarif   # for GitHub code scanning and other SARIF tools
tollbar init                                 # writes .tollbar.yml
```

As a deploy gate:

```bash
tollbar review --since-deploy --gate major || { echo "Deploy blocked"; exit 1; }
./deploy.sh && tollbar mark-deploy
```

The verdict says what was actually reviewed. If the AI is off, fails or hits the monthly cap, you get `Rules only` or `NO AI` instead of a plain `OK`. Add `--require-ai` (or `require_ai: true`) to exit with code 4 in that case, so a gate never passes on rules alone by accident.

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

**Cost:**
- Each review shows what it cost and what you've spent this month.
- With `budget_usd_month`, reviews switch to rules only once the month's spend reaches the cap. When the model's price is known (Anthropic model ids, or `ai.price`), tollbar also estimates each review first and skips the one that would go over.
- For models tollbar doesn't know, set `ai.price: { input, output }` (US$ per million tokens).
- **The same change is never paid for twice.** The AI's answer for each file is kept in `.git/tollbar/cache` for 14 days. When the Claude Code hook already reviewed a file, the pre-push and the deploy gate reuse that answer and only send what changed. `--no-cache` asks again.

**Privacy:**
- Your code only goes to the AI you chose.
- Secrets it detects are masked before sending.
- A repo's own `.tollbar.yml` can't make tollbar run a command, use another URL or read another key variable for the AI. Those settings only apply in CI or after `tollbar trust`, and trust is dropped when the file changes.
- Package checks send only package names to the public npm registry, never names from a private registry in `.npmrc`. `--offline` or `check_registry: false` turns them off.
- `tollbar review --dry-run` shows what would be sent and where, and sends nothing; add `--dump file` for the exact text.
- For a company security review: [docs/security.md](docs/security.md).

![Real output of tollbar review --dry-run: which files would go to the AI and to which account, the .env file that is never sent, and 2 secrets masked before sending. Nothing was sent.](https://ernestojost.github.io/tollbar/readme-dryrun.png)

## With Claude Code: no "done" with bugs

```bash
tollbar hook install          # in a repo, or in a folder that holds many repos
tollbar hook install --ai     # also review the logic (15-40 s each time)
tollbar hook uninstall        # take it out again (other hooks stay as they were)
```

When the agent finishes a task, tollbar reviews that session's work, including what the agent already committed:
- **Something serious:** it hands it back so the agent fixes it before stopping.
- **Nothing serious:** you won't notice; rules only takes under 2 s.
- **Loop protection:** it blocks at most once per task, and hands each problem back only once per session.
- **False alarms:** you decide, not the agent.

**With `--ai`, it also compares what you asked with what changed.** tollbar reads your last messages to the agent in that session and makes one extra AI call:
- **Asked for and not done:** goes back to the agent, which either does it or tells you plainly that it isn't done.
- **Changed without anyone asking** (a config value, a deleted test, a new dependency): shown to you, not to the agent. Want it undone? Tell the agent. Fine as it is? `tollbar ignore <n>`.
- **Where the conversation goes:** by default this only runs when the AI is Claude Code itself (the conversation is already in that account) or a local model. `request_check: false` turns it off; `request_check: true` allows any AI. [What is sent](docs/security.md).

Outside the hook, pass the request yourself: `tollbar review --since <commit> --task "what you asked"` (or `--task-file`). On 14 made-up cases, run 3 times with Sonnet, it caught 12 of 12 things asked and not done and 9 of 9 changes nobody asked for, with no false "not done" ([how it was measured](https://ernestojost.github.io/tollbar/guide.html#what-you-asked-vs-what-changed)).

**Every repo at once: the plugin.** Instead of installing the hook repo by repo, install tollbar's Claude Code plugin once:

```bash
npm install -g @ernestojost/tollbar           # the plugin runs this CLI
claude plugin marketplace add ernestojost/tollbar
claude plugin install tollbar@tollbar
```

- Inside Claude Code it's `/plugin marketplace add ernestojost/tollbar`, then `/plugin install tollbar@tollbar`.
- It's rules only by default. To add the AI, turn on its option in `/plugin configure tollbar@tollbar`. Which AI it uses still comes from your tollbar settings.
- A repo with its own `tollbar hook install` keeps that hook, and the plugin steps aside there, so nothing runs twice.
- `/tollbar:review` reviews whenever you want and fixes what's serious. Only you decide on false alarms.
- [Guide: the plugin](https://ernestojost.github.io/tollbar/guide.html#claude-code-plugin).

## Codex, Cursor and other agents

```bash
tollbar hook install --agents      # adds a short block to AGENTS.md
```

Agents that read `AGENTS.md` (Codex, Cursor, Copilot, Gemini CLI and others) then run `tollbar review --gate major` before they say a task is done, and fix what's serious. It's an instruction the agent follows, not a hook, so nothing forces it; the git hooks still apply to everyone.
- `--file CLAUDE.md` (or `GEMINI.md`) puts it in another file.
- `--print` only shows the block, so you can paste it yourself.
- `tollbar hook uninstall --agents` takes it out and leaves the rest of the file as it was.

## At work: local only, with your company's Claude

If your company's GitHub can't be connected to outside tools, tollbar still works. It runs on your machine, against your local clone, and never talks to GitHub.

```bash
tollbar setup                      # answer "On my work machine"
tollbar status                     # check what got installed
tollbar review --base origin/main  # what your branch adds, like a PR review
```

The work profile adds nothing to the repo:
- **Settings:** in `~/.tollbar/config.yml`, outside every repo.
- **Before every push, and on every commit:** hooks in `.git/hooks/pre-push` and `.git/hooks/pre-commit`, which belong to your clone and are never committed. If the repo sends its hooks elsewhere (`core.hooksPath`), setup asks first, and it never overwrites a hook that isn't tollbar's.
- **husky, lefthook or pre-commit:** tollbar notices the hook manager and prints what to add to its config instead (`tollbar hook pre-commit` / `tollbar hook pre-push`). For the pre-commit framework, the hook ids are `tollbar` and `tollbar-pre-push` ([details](https://ernestojost.github.io/tollbar/guide.html#husky-lefthook-and-pre-commit)).
- **When Claude Code finishes:** the hook goes in `.claude/settings.local.json`, and setup makes git ignore it (through `.git/info/exclude`, without touching `.gitignore`).
- **Internal package names stay inside:** `check_registry: false`, so imports are never looked up on the public npm registry.
- **The conversation with the agent is never read:** `request_check: false`, so the Claude Code hook doesn't compare what was asked with what changed. Turn it on by hand if you want it.
- **False alarms** you mark with `tollbar ignore` are kept inside `.git` (`learnings: local`), not in the repo.

More:
- **AI:** with `provider: claude-cli`, tollbar uses your Claude Code with whatever account it is logged into, including a company account.
  - If Claude Code reaches Claude through Bedrock, Vertex, an internal gateway or an API key helper set in `~/.claude/settings.json`, tollbar passes those settings along.
  - Company-wide (managed) settings always apply.
- **Skip the check once:** `git push --no-verify` or `git commit --no-verify`.
- **Take it out:** `tollbar hook uninstall --git`, `--pre-commit` and `--local` remove only tollbar's own hooks.

## On GitHub

Copy [examples/github-workflow.yml](examples/github-workflow.yml) to `.github/workflows/tollbar.yml` and add your AI secret.

**On a PR:**
- Inline comments on each problem line, with one-click suggestions when the AI knows the exact fix.
- A single summary comment, updated on every push.
- Incremental: each push, the AI only looks at what changed.
- No repeated comments, and threads close themselves once fixed.

**On a push without a PR:** a commit comment.

**Always, even without write permission:** annotations on the diff and a job summary.

With `gate: major`, the job fails when something is serious. Make it a required check to block merges.

**GitHub code scanning (optional):** findings in the repo's Security tab and on the PR diff, from a SARIF file. The example workflow has the lines, commented out: `security-events: write`, `sarif-file: tollbar.sarif` and an `upload-sarif` step. Free on public repos; private ones need GitHub Code Security. Code scanning closes any alert missing from the latest upload, so:
- with `sarif-file`, every push to a PR is reviewed in full, not incrementally;
- upload from PRs only (the example's `if:` does it), since a push review covers just the pushed commits.

**Security:**
- tollbar refuses to run on `pull_request_target`.
- Fork PRs get no secrets, so they're reviewed with rules only.
- Diff content is treated as data, never as instructions to the AI.

## False alarms: tollbar learns

```bash
tollbar ignore 2 --reason "on purpose: the id is validated upstream"
tollbar ignore 3 --rule --path "tools/**" --reason "internal scripts"
```

Learnings go to `.tollbar/learnings.md`, a normal file in your repo that you can read, edit, revert and commit. Anything recorded there isn't flagged again. With `learnings: local` (the work profile), they stay in that clone's `.git` folder instead.

On GitHub, reply "false positive" (or "ignorar", "falso positivo") to a tollbar comment:
- tollbar commits the learning to the PR branch, answers and resolves the thread;
- only replies from people with write access count.

## Server vs git

```bash
tollbar drift --ssh root@my-server --path /var/www/site --ignore package.json --strict
```

Over SSH, compares the server with the last deploy and reports:
- **hand-edited files:** a deploy would overwrite them;
- **missing files**;
- **files git doesn't know about:** leftovers, or injected files on a hacked site.

## Telegram alerts

```bash
export TOLLBAR_TELEGRAM_TOKEN=123456:ABC...   # your bot (@BotFather)
export TOLLBAR_TELEGRAM_CHAT=123456789
tollbar review --since-deploy --gate major --notify
```

## Does it help? Measure it

```bash
tollbar stats              # of what it flagged: how much got fixed, how much was a false alarm
tollbar eval --limit 10    # would tollbar have caught the bugs you already fixed?
```

`eval` uses your own "fix" commits:
1. `git blame` finds the commit that introduced the bug;
2. tollbar reviews that commit as if it were new;
3. it checks whether those lines were flagged.

Many "fix" commits are about design or copy, which no review can see, so read the misses one by one.

Real bugs tollbar caught, with what it printed at the time: [Caught for real](docs/caught.md). What it misses, and why: [What tollbar doesn't see](docs/blind-spots.md).

A [benchmark](docs/benchmark.md) of 33 small changes with bugs we planted ourselves, reviewed 3 times each with Sonnet: 0.3.21 caught 36 of 36 bugs that need the code of a function the change calls (0.3.17: 11 and 12 of 36), with 6 false alarms in 36 clean reviews, none blocking (0.3.17: 9 and 11, with 6 and 8 blocking). The benchmark lives in the repo, not in the npm package: clone it and run `npm run bench`.

## Project rules

The AI reads and follows `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.github/copilot-instructions.md` and `.tollbar/rules.md`.

## More

The [full guide](https://ernestojost.github.io/tollbar/guide.html) covers every command and setting, with real examples.

## Development

```bash
npm install && npm run typecheck && npm test
TOLLBAR_DEBUG=debug.txt tollbar review    # saves AI prompts and responses
```

MIT license.
