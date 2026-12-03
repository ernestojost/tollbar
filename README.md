# tollbar

**Code review before you deploy, for people who ship without pull requests.** Especially useful when an AI wrote the code.

[Español](README.es.md)

- **Free, no server.** Runs on your machine or in your GitHub Actions, with the AI you already have: your Claude Code, any API, or a local model. AI costs go to your own account.
- **Rules first, AI on top.** Deterministic rules run instantly with no AI. They catch:
  - leaked keys and committed `.env` files;
  - SQL injection, XSS and CSRF in PHP/WordPress;
  - npm packages that don't exist;
  - code the AI cut short (`// ... rest of the code`);
  - tests that assert nothing.

  Then the AI reviews the logic, and a second skeptical pass tries to refute each finding so fewer false alarms reach you.
- **Plain language.** Every finding is explained simply, and you get a **ready-to-paste prompt for your coding agent**.
- **No PR needed.** Review everything since the last deploy and block it if something is serious.

> tollbar speaks English and Spanish: it follows your system language. Force one with `language: en` (or `es`) in `.tollbar.yml`, or `TOLLBAR_LANG`.

## Install

```bash
npm install -g @ernestojost/tollbar   # Node.js 20+ and git
tollbar review              # in any repo
```

For the AI, have one of these:
- **Claude Code installed and logged in (`claude`):** tollbar picks it up with no config.
- **An API key** for one of the providers below.
- **Any AI CLI** that reads a prompt on stdin.

Without any of them, tollbar runs rules only.

**Or let your coding agent set it up.** Paste this into Claude Code:

> Install and set up tollbar on this machine following https://ernestojost.github.io/tollbar/setup.md and turn it on in this repo.

The agent follows [docs/setup.md](docs/setup.md). It keeps everything local and asks before touching a repo.

## Usage

```bash
tollbar review                               # uncommitted changes, or the last commit
tollbar review --since-deploy --gate major   # everything since the last deploy; exit 2 if serious
tollbar mark-deploy                          # after deploying
tollbar review --base main                   # a branch against main
tollbar review --all                         # the whole project (inherited site, first day)
tollbar review --no-ai                       # rules only, instant
tollbar init                                 # writes .tollbar.yml
```

As a deploy gate:

```bash
tollbar review --since-deploy --gate major || { echo "Deploy blocked"; exit 1; }
./deploy.sh && tollbar mark-deploy
```

## Choose your AI (`.tollbar.yml`)

| `provider` | Uses | You set |
|---|---|---|
| `claude-cli` | Your Claude Code, with your subscription or API key | `model: sonnet` (or `haiku` / `opus`) |
| `cli` | Any command that reads the prompt on stdin | `command: "gemini -p"`, `"codex exec"`, `"ollama run qwen2.5-coder"` |
| `anthropic` | Anthropic API (official SDK) | `ANTHROPIC_API_KEY`; default `claude-opus-5-5` |
| `openai` | OpenAI API | `OPENAI_API_KEY` and `model` |
| `openrouter` | OpenRouter (hundreds of models) | `OPENROUTER_API_KEY` and `model` |
| `gemini` | Google API | `GEMINI_API_KEY` and `model` |
| `ollama` | Local model, free | `model`, with `ollama serve` running |
| `openai-compatible` | DeepSeek, Groq, any OpenAI-compatible API | `base_url`, `api_key_env` and `model` |
| `none` | Rules only | |

```yaml
ai:
  provider: anthropic
  model: claude-sonnet-5-5   # claude-opus-5-5 reviews best; claude-haiku-5-5 is the cheapest
budget_usd_month: 5          # monthly cap; once reached, reviews run with rules only
language: en
```

**Cost:**
- Each review shows what it cost and what you've spent this month.
- With `budget_usd_month`, tollbar estimates the cost before calling the AI and never goes over the cap.
- For models tollbar doesn't know, set `ai.price: { input, output }` (US$ per million tokens).

**Privacy:**
- Your code only goes to the AI you chose.
- Secrets it detects are masked before sending.
- A repo's own `.tollbar.yml` can't make tollbar run a command, use another URL or read another key variable for the AI. Those settings only apply in CI or after `tollbar trust`, and trust is dropped when the file changes.
- Package checks send only package names to the public npm registry. `--offline` turns that off.

## With Claude Code: no "done" with bugs

```bash
tollbar hook install          # in a repo, or in a folder that holds many repos
tollbar hook install --ai     # also review the logic (15-40 s each time)
```

When the agent finishes a task, tollbar reviews what's left uncommitted:
- **Something serious:** it hands it back so the agent fixes it before stopping.
- **Nothing serious:** you won't notice; rules only takes under 2 s.
- **Loop protection:** it blocks at most once per task.
- **False alarms:** you decide, not the agent.

## At work: local only, with your company's Claude

If your company's GitHub can't be connected to outside tools, tollbar still works. It runs on your machine, against your local clone, and never talks to GitHub.

```bash
tollbar init --global              # ~/.tollbar/config.yml: your settings, nothing added to the repo
tollbar hook install --git --ai    # review before every git push; stops it if something is serious
tollbar hook install --local       # Claude Code: review when the agent finishes (kept out of git)
tollbar review --base origin/main  # what your branch adds, like a PR review
```

- **AI:** with `provider: claude-cli`, tollbar uses your Claude Code with whatever account it is logged into, including a company account.
  - If Claude Code reaches Claude through Bedrock, Vertex, an internal gateway or an API key helper set in `~/.claude/settings.json`, tollbar passes those settings along.
  - Company-wide (managed) settings always apply.
- **Internal package names stay inside.** Put `check_registry: false` in `~/.tollbar/config.yml` so imports are never looked up on the public npm registry.
- **Skip the check once:** `git push --no-verify`.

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

**Security:**
- tollbar refuses to run on `pull_request_target`.
- Fork PRs get no secrets, so they're reviewed with rules only.
- Diff content is treated as data, never as instructions to the AI.

## False alarms: tollbar learns

```bash
tollbar ignore 2 --reason "on purpose: the id is validated upstream"
tollbar ignore 3 --rule --path "tools/**" --reason "internal scripts"
```

Learnings go to `.tollbar/learnings.md`, a normal file in your repo that you can read, edit, revert and commit. Anything recorded there isn't flagged again.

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

## Project rules

The AI reads and follows `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.github/copilot-instructions.md` and `.tollbar/rules.md`.

## Development

```bash
npm install && npm run typecheck && npm test
TOLLBAR_DEBUG=debug.txt tollbar review    # saves AI prompts and responses
```

MIT license.
