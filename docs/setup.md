# Set up tollbar: instructions for a coding agent

You are a coding agent (Claude Code or similar) helping a person install **tollbar** on this machine. Follow the steps in order. After each step, tell the person what happened in plain words and in their language. Ask before anything that changes a repository.

## What tollbar is

- A code review CLI that runs on this machine, against local git repos. It needs no account, has no server, and never connects to GitHub or any other remote.
- It runs deterministic rules first, then reviews the logic with the AI the person already has.
- With **Claude Code** installed and logged in, tollbar uses it automatically (`provider: claude-cli`). That includes personal, Team and Enterprise accounts, and Bedrock, Vertex or gateway setups.
- npm package: `@ernestojost/tollbar`. Command: `tollbar`. Requires Node.js 20+ and git.
- Full docs: https://github.com/ernestojost/tollbar#readme

## Ground rules

- Don't commit anything to the person's repositories. Everything below lives outside the repo or in files git ignores.
- Don't change company-managed settings, proxies or security tools, and don't try to get around a block. If something is blocked, stop and explain what failed.
- Never put tokens or keys in any file or command.

## 1. Check the machine

Run each of these:

```
node -v
git --version
claude --version
```

- `node -v` must be 20 or higher. If Node is missing or older, stop and tell the person. Don't install Node on a company machine without asking.
- If `claude` is missing, tollbar still works, but with rules only (no AI). Tell the person.

## 2. Install

```
npm install -g @ernestojost/tollbar
tollbar --version
```

If the install fails, stop and show the person the error. Typical causes are a company proxy or a blocked public registry. Check `npm config get registry`: many companies use an internal npm mirror, and the person may need to ask for the package there.

## 3. Personal settings (nothing goes into the repo)

```
tollbar init --global
```

This writes `~/.tollbar/config.yml` (on Windows, `%USERPROFILE%\.tollbar\config.yml`). It applies to every repo on this machine. A repo's own `.tollbar.yml`, if one exists, wins.

Edit that file:

- **On a work machine**, uncomment `check_registry: false`. Otherwise tollbar looks up imported package names on the public npm registry, which would reveal internal package names.
- tollbar answers in the system language (English or Spanish). If the person prefers another one, set `language: en` or `language: es`.

## 4. First review (read-only)

In the repo the person names:

```
cd <repo>
tollbar review
```

This reviews uncommitted changes, or the last commit if there are none. It doesn't modify any file in the repo.

Check the last line of the output:

- **`AI: claude-cli (...)`** (in Spanish, **`IA: claude-cli (...)`**): the AI review works.
- **`no AI (rules only)`** or an error: run `claude -p "reply with ok"`.
  - If that fails too, Claude Code isn't logged in or can't run non-interactively. Tell the person: they may need to run `claude` and log in, or company policy may not allow it.
  - If it works, show the person the tollbar error.

## 5. Review before every push (ask first, per repo)

First run `git config core.hooksPath`.

- **If it prints nothing:** run the command below. It writes `.git/hooks/pre-push`, which belongs to this clone only and is never committed.
- **If it prints a folder** (for example `.husky`): that folder is usually committed. Ask the person before installing, because the hook would become part of the repo.

```
tollbar hook install --git --ai
```

- If a pre-push hook already exists, tollbar does not overwrite it. It prints one line to add to the existing hook; ask the person before adding it.
- Each push now gets reviewed. If something serious shows up, the push stops and tollbar explains why.
- To push anyway, once: `git push --no-verify`.
- Leave out `--ai` for rules only. That takes under a second instead of 15 to 40 seconds.

## 6. Review when Claude Code finishes a task (optional, ask first)

```
tollbar hook install --local --ai
```

This adds a Stop hook to `.claude/settings.local.json`. Then check that git ignores that file:

```
git check-ignore -q .claude/settings.local.json && echo ignored
```

If it doesn't print `ignored`, tell the person, so the file isn't committed by accident.

## 7. Wrap up

Tell the person:

- **What was installed and where:** the global npm package, `~/.tollbar/config.yml`, and the hooks in each repo.
- **How to review on demand:**
  - `tollbar review`: uncommitted changes, or the last commit.
  - `tollbar review --base origin/main`: everything the branch adds.
- **How to skip one push:** `git push --no-verify`.
- **How to silence a false alarm:** `tollbar ignore <n> --reason "why"`. It writes `.tollbar/learnings.md` inside the repo, and the person decides whether to commit it.
