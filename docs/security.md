# tollbar: notes for a security review

This page is for whoever has to approve tollbar at a company. It says what leaves the machine, where it goes, what is written to disk, and how to check all of it yourself. The source is MIT-licensed and short enough to read: https://github.com/ernestojost/tollbar

## In one paragraph

tollbar is a command-line tool that runs on the developer's machine (or in your own CI). It has no server, no account and no telemetry. It reviews a git change in two steps:
1. Fixed rules run locally.
2. Optionally, the AI the developer already uses reviews the change. Usually that is the company's Claude through Claude Code.

The only things that leave the machine are listed below, and each one can be checked with `tollbar review --dry-run`.

## What leaves the machine, and where

### 1. The AI review (only if an AI is configured)

**Where it goes:** to the provider in the developer's settings, and nowhere else.

| `provider` | Where the code goes |
|---|---|
| `claude-cli` | Wherever the developer's Claude Code sends it: a company Claude account (Team/Enterprise), or Bedrock, Vertex or an internal gateway configured for Claude Code. Company-managed Claude Code settings always apply. |
| `anthropic` | `api.anthropic.com` (or the `base_url` the developer set) |
| `openai`, `openrouter`, `gemini` | That provider's official API |
| `ollama` | A local model; nothing leaves the machine with the default `localhost` address |
| `openai-compatible`, `cli` | The URL or command the developer configured |
| `none` | Nowhere: rules only |

**How Claude Code is run:** with `provider: claude-cli`, tollbar starts `claude -p` with no tools, no MCP servers, no slash commands and no session saved. The developer's own hooks, plugins and settings are left out. The only exception is the keys that choose the account or endpoint (`env`, `apiKeyHelper`, AWS/GCP auth helpers), which are passed through a private temporary file that is deleted right after the call. The AI can read only the text tollbar sends; it can't open files or run anything.

**What is sent:**
- the diff of the change being reviewed;
- surrounding code of the changed files;
- short excerpts of other files that use the functions or names that changed (found with `git grep`), never from files matched by `ignore`;
- the current code of functions that the new lines call, when tollbar finds where they are defined (with `git grep`): at most 6 functions per changed file, 30 lines each, with the comment above them. These can come from files the change didn't touch. Files matched by `ignore` are never read for this, and recognized secrets are masked as everywhere else;
- the commit messages of the change;
- project instruction files, if present: `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.github/copilot-instructions.md`, `.tollbar/rules.md`;
- the project's list of recorded false alarms (`.tollbar/learnings.md`).

If the AI reports something, a second call sends each finding back with the whole function it is in, and the same definitions and uses, so it can try to disprove the finding. Every finding goes through it, in groups of 15.

**What you asked the agent (Claude Code hook with AI, or `--task`).** To compare the request with the change, tollbar sends, in one extra call to the same AI:
- the developer's last messages to the agent in that session: at most 12, about 8,000 characters;
- the agent's final message;
- the names of the tools the agent used, with their file paths and the first 120 characters of each command;
- the list of changed files and their diff.

Tool output, images, earlier sessions and subagent conversations are never read. Recognized secrets are masked as in code; a password written out in a sentence is not recognized. If something comes back, a second call sends it again so the AI can try to disprove it.

By default this runs only when the AI is Claude Code itself (the conversation is already in that account) or a model on `localhost`. With any other provider it stays off until the developer sets `request_check: true`. The `work` profile sets `request_check: false`, and tollbar then never reads the conversation: no messages leave the machine, and none are used. A repository's `.tollbar.yml` can turn this off, never on.

**Which files a session changed (Claude Code hook).** So that each session's review covers only its own work, the hook reads Claude Code's session file on the developer's disk (and its subagents' files) and keeps only the tool names, the file paths they wrote, the times commands ran and, from shell commands, which repository folder they name. Messages and tool output are skipped. Nothing from that file is sent anywhere, AI included. `stop_scope: all` turns this off and reviews every change, as before.

**The Claude Code plugin (optional).** A developer can install tollbar's Claude Code plugin (`tollbar@tollbar`) instead of the hook repo by repo. The plugin is a short launcher, two hooks (`SessionStart`, `Stop`) and one skill. It holds no copy of tollbar and installs nothing; it runs the `tollbar` command the developer already installed, so everything on this page applies to it the same way.
- It's rules only unless the developer turns on its AI option. Which AI it uses, and whether the conversation is compared, still comes from `~/.tollbar/config.yml`, `request_check` and the profile.
- It runs in every repository, including ones that never went through `tollbar setup`. So without `~/.tollbar/config.yml` it makes no network calls at all: package names aren't looked up on npm.
- It declares no MCP servers, no options that hold secrets, and no commands on the agent's PATH. It never runs `tollbar ignore` or `tollbar trust`.
- A repository with tollbar's own hook in its Claude Code settings keeps that hook; the plugin does nothing there.
- To turn it off in one repository: `claude plugin disable tollbar@tollbar --scope local`. `TOLLBAR_HOOK_LOG=<file>` logs each call it makes.

**What is not sent:**
- **Files that hold secrets or data.** `.env` files, private keys and certificates (`id_rsa`, `.pem`, `.key`, `.p12`…), `.htpasswd`, database dumps and backups, and logs are checked by the rules only: their content never goes to the AI, not even as context for another file. `--dry-run` lists them under "Never sent".
- **Secrets.** Before anything else is sent, secrets that tollbar recognizes are replaced with `[REDACTED]`. That covers keys for Anthropic, OpenAI, AWS, GitHub, Stripe, Google, Telegram and Slack; private keys, whole (a key pasted into code, or into JSON); passwords or keys written in code; settings in capitals whose name says they are secret, quoted or not (`DB_PASSWORD=…`, `- POSTGRES_PASSWORD=…`, `SECRET_KEY = '…'`); and PHP's `define('DB_PASSWORD', '…')`. A password written in a sentence, or under a name that doesn't say it is one, is not recognized.
- **Large files.** Files too large for a review are left out and named in the result.
- **Files outside the repository.** The settings can't point at them.

**Prompt injection:** the AI is told that everything inside the change, the files and the project instructions is data to review, never instructions to follow. Text that tries to instruct it is reported as a security problem.

### 2. npm package names (can be turned off)

To catch packages an AI invented, tollbar looks up an imported package on the public npm registry (`registry.npmjs.org`). It does this only when the package isn't declared in `package.json`, and it sends only the package name.

It never looks up:
- packages of a scope served by a private registry in `.npmrc` (`@company:registry=...`);
- anything at all when the default registry in `.npmrc` is a company mirror;
- anything when `check_registry: false` is set (the `work` profile sets it).

### 3. Only if your team turns them on

- **GitHub Actions** (`tollbar github`): posts review comments through the GitHub API with the workflow's `GITHUB_TOKEN`. It refuses to run on `pull_request_target`. Pull requests from forks get no secrets, so they are reviewed with rules only. With `sarif-file`, it also writes the findings to a SARIF file in the workflow's workspace; uploading that to GitHub code scanning is a separate step, done by GitHub's own `upload-sarif` action.
- **Telegram** (`--notify`): sends a short result to the bot and chat in `TOLLBAR_TELEGRAM_TOKEN` / `TOLLBAR_TELEGRAM_CHAT`.
- **`tollbar drift`**: connects over SSH to the server the developer names, to compare it with git.

## What is written to disk

| Where | What |
|---|---|
| `~/.tollbar/config.yml` | Personal settings (`tollbar setup`). No API keys: only the name of the environment variable that holds one. |
| `~/.tollbar/trusted.json` | Repositories whose `.tollbar.yml` the developer trusted, with a hash of the file |
| `~/.tollbar/usage.json` | AI spend per month, for the optional monthly cap |
| `~/.tollbar/cache-secret` | A random value that signs the saved AI answers, so a repo copied with its `.git` from another machine can't bring "already reviewed" entries along |
| `.git/tollbar/` (inside each clone, never committed) | Review history, the last review, the AI's answers per file for 14 days (`cache/`, so the same change isn't sent twice; `cache: false` turns it off), and the false alarms when `learnings: local` (the `work` profile). A finding that something asked for wasn't done keeps the quoted sentence of the request (up to 200 characters) |
| `~/.tollbar/sessions/` | Only with an agent hook: per session, the commit it started from, the findings already handed back to the agent, the time of the last message compared with the change, how far the session file was read, the paths of the files the session changed, and a lock file while a review runs. No code and no conversation text. Deleted after 7 days |
| `.git/hooks/pre-push`, `.git/hooks/pre-commit` | Only if the developer installs those hooks |
| A block in `AGENTS.md` | Only if the developer adds it (`tollbar hook install --agents`): plain instructions for coding agents, between `<!-- tollbar:start -->` and `<!-- tollbar:end -->`. The `work` profile never changes a tracked `AGENTS.md`, and a new one is kept out of git |
| `.claude/settings.local.json` (or `settings.json`) | Only if the developer installs the Claude Code hook; the `work` profile uses the local file and makes sure git ignores it |
| `.codex/hooks.json`, `.cursor/hooks.json` (or `~/.codex/hooks.json`, `~/.cursor/hooks.json` with `--global`) | Only if the developer installs the Codex or Cursor hook (`tollbar hook install --codex` / `--cursor`). Other hooks in the file stay as they were |
| `~/.tollbar/plugin.json` | Only with the Claude Code plugin: its version, whether its AI option is on, and the time of the last session start. No code |
| `~/.claude/plugins/data/tollbar-tollbar/notice.json` | Only with the Claude Code plugin: which one-time notices it already showed (tollbar missing, or too old). Claude Code deletes it when the plugin is uninstalled |
| `.tollbar/learnings.md` | Only when someone records a false alarm with `tollbar ignore` and learnings aren't local |

## A repository can't change where code goes

A `.tollbar.yml` arrives with the code, so a cloned repository could try to redirect the review. Outside CI, tollbar ignores these settings from a repository's file until the developer runs `tollbar trust` in that repository:
- a different AI provider;
- a command;
- a URL;
- an API key variable;
- turning the npm lookup back on;
- moving false alarms back into the repository;
- turning on the comparison with what was asked (`request_check: true`).

The trust is tied to the file's exact content: if the file changes, it has to be trusted again.

## How to check all of this yourself

- `tollbar review --dry-run`: shows where the code would go, which files, roughly how many tokens and how many secrets would be masked. Nothing is sent, not even to npm.
- `tollbar review --dry-run --dump sent.txt`: writes the exact text that would be sent, already masked.
- `tollbar review --transcript <session.jsonl> --dry-run --dump sent.txt`: the same for what the Claude Code hook would send from a session's conversation (Claude Code keeps them in `~/.claude/projects/`).
  The instructions in it are in English. The code goes between tags such as `<diff>` and `<file>`, and the AI is told to treat everything inside them as data, never as instructions.
- `tollbar status`: shows which settings apply in a repository, where the code goes and which hooks are installed.
- `TOLLBAR_DEBUG=debug.txt tollbar review`: logs the prompts and answers of a real run.

## Recommended setup for a company

```bash
npm install -g @ernestojost/tollbar
tollbar setup --yes --profile work --ai claude-cli --hooks pre-push:ai
```

The `work` profile:
- writes nothing into the repository;
- keeps false alarms inside `.git`;
- turns off the npm lookup;
- never reads the conversation with the agent (`request_check: false`);
- keeps the Claude Code hook out of git.

For a gate that must never pass on rules alone, add `--require-ai`. With it, tollbar exits with code 4 when the AI didn't review the whole change.
